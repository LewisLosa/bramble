import Capacitor
import CryptoKit
import Foundation
import UIKit

/**
 * Outbound HTTP for hosts the WKWebView cannot reach.
 *
 * The WebView's origin is `capacitor://localhost`, which an API that sends no CORS headers grants
 * nothing, so requests to those hosts leave from here instead. The `jsName` matches Android's
 * plugin so one shared adapter drives both. See @core/adapters/http.
 *
 * Two rules, and `CapacitorHttp` keeps neither, which is why this exists rather than using it:
 * its `HttpRequestHandler` calls `setCookiesFromResponse` on every reply, parsing the host's
 * `Set-Cookie` into the Capacitor cookie manager and syncing it into the WebView, and outbound
 * the `URLRequest` default of `httpShouldHandleCookies = true` attaches whatever is in shared
 * storage. An ambient session outranking an Authorization header has already cost this repo a
 * day once (1255ab7b).
 *
 * So: an ephemeral session that accepts no cookies and a delegate that refuses redirects. A
 * redirect out of an API call means the session was rejected and the destination is an HTML
 * login page, so the 3xx is returned as itself, with its `location`, and the caller can say "bad
 * key" rather than failing opaquely somewhere else, or check where it points and follow it itself
 * (a site's icon).
 */
@objc(NativeHttpPlugin)
public class NativeHttpPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeHttpPlugin"
    public let jsName = "NativeHttp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "download", returnType: CAPPluginReturnPromise)
    ]

    /// Answers every redirect with "do not follow", which surfaces the 3xx as the response.
    fileprivate class RefuseRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(nil)
        }
    }

    private let redirectDelegate = RefuseRedirects()

    /// One session for the plugin, so connections are reused and the delegate is retained once.
    /// Cookies are refused four ways because each one alone has been enough to miss: no storage,
    /// no accept policy, no set, and `httpShouldHandleCookies = false` per request below.
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        // Per-request timeouts are set in send(), scaled to the body. This is only the ceiling.
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 3600
        return URLSession(configuration: config, delegate: redirectDelegate, delegateQueue: nil)
    }()

    /// The request `call` describes, minus its body. Nil, with the call rejected, if malformed.
    private func request(for call: CAPPluginCall) -> URLRequest? {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("Missing or unparseable url")
            return nil
        }
        // The JS side hands over the WebView's own reading of the address, which never has a login
        // in it. One that does is read differently here than where it was checked.
        guard url.user == nil, url.password == nil else {
            call.reject("An address with a login in it is not sent")
            return nil
        }
        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"
        request.httpShouldHandleCookies = false
        if let headers = call.getObject("headers") {
            for (name, value) in headers {
                if let value = value as? String {
                    request.setValue(value, forHTTPHeaderField: name)
                }
            }
        }
        return request
    }

    /// iOS's request timeout counts only data RECEIVED, and nothing arrives while a body is
    /// uploading, so it has to cover the whole upload. Measured: a 2 MiB upload at 20 KiB/s,
    /// bytes moving the entire time, died at exactly 60s with a flat limit. Scaled to the body
    /// at an 8 KiB/s floor (a poor 2G uplink), a small request keeps ~60s to notice a stall and
    /// a vault gets time: 2 MiB gets about five minutes.
    private func timeout(forBody size: Int) -> TimeInterval {
        60 + Double(size) / 8_192
    }

    @objc func send(_ call: CAPPluginCall) {
        guard var request = request(for: call) else { return }
        // Bodies cross as base64, as the crypto plugin's bytes do: the bridge is JSON, and a JSON
        // string cannot carry arbitrary bytes.
        if let encoded = call.getString("body") {
            guard let body = Data(base64Encoded: encoded) else {
                call.reject("Request body was not valid base64")
                return
            }
            request.httpBody = body
        }
        request.timeoutInterval = timeout(forBody: request.httpBody?.count ?? 0)
        // A reply from a host that isn't one of the user's services (a site's icon) comes with caps
        // on its size and time, so it is read as it arrives rather than whole.
        if let limit = call.getInt("maxBytes") {
            let deadline = call.getInt("timeoutMs").map { DispatchTimeInterval.milliseconds($0) }
            run(call) { done in
                let task = self.session.dataTask(with: request)
                task.delegate = CappedReply(limit: limit) { data, response, error in
                    done(response, error) { http in Self.reply(http, data) }
                }
                if let deadline {
                    DispatchQueue.global().asyncAfter(deadline: .now() + deadline) { [weak task] in
                        task?.cancel()
                    }
                }
                return task
            }
            return
        }
        run(call) { done in
            self.session.dataTask(with: request) { data, response, error in
                done(response, error) { http in Self.reply(http, data ?? Data()) }
            }
        }
    }

    /// A reply for the webview: its status, its body as base64, and its headers, names lower-cased
    /// as the other transports give them.
    private static func reply(_ http: HTTPURLResponse, _ body: Data) -> PluginCallResultData {
        var headers: [String: String] = [:]
        for (name, value) in http.allHeaderFields {
            if let name = name as? String, let value = value as? String {
                headers[name.lowercased()] = value
            }
        }
        return ["status": http.statusCode, "body": body.base64EncodedString(), "headers": headers]
    }

    /// What a capped reply fails with once it runs past its limit.
    private struct ReplyTooLarge: LocalizedError {
        let limit: Int
        var errorDescription: String? { "the reply is over \(limit) bytes" }
    }

    /// Reads one reply up to `limit` bytes and fails it past that: up front when it says so, else
    /// as soon as that many have arrived. A task's own delegate, so it refuses redirects too.
    private final class CappedReply: RefuseRedirects, URLSessionDataDelegate {
        private let limit: Int
        private let finish: (Data, URLResponse?, Error?) -> Void
        private var data = Data()
        private var tooLarge = false

        init(limit: Int, finish: @escaping (Data, URLResponse?, Error?) -> Void) {
            self.limit = limit
            self.finish = finish
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            tooLarge = response.expectedContentLength > Int64(limit)
            completionHandler(tooLarge ? .cancel : .allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
            guard !tooLarge else { return }
            if data.count + chunk.count > limit {
                tooLarge = true
                dataTask.cancel()
                return
            }
            data.append(chunk)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if tooLarge {
                finish(Data(), nil, ReplyTooLarge(limit: limit))
            } else {
                finish(data, task.response, error)
            }
        }
    }

    /// `send`, with the body streamed from a file rather than carried across the bridge: a backup
    /// too large for one message, spooled to disk by the webview a chunk at a time. The length
    /// is the file's, declared in full, so a server can tell a short body from a whole one.
    @objc func sendFile(_ call: CAPPluginCall) {
        guard var request = request(for: call) else { return }
        guard let path = call.getString("path") else {
            call.reject("Missing path")
            return
        }
        let file = URL(fileURLWithPath: path)
        guard let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int
        else {
            call.reject("The body file is missing")
            return
        }
        request.timeoutInterval = timeout(forBody: size)
        run(call) { done in
            self.session.uploadTask(with: request, fromFile: file) { data, response, error in
                done(response, error) { http in Self.reply(http, data ?? Data()) }
            }
        }
    }

    /// The response body written to `path`, whatever the status, and the SHA-256 of what was
    /// written: a mailbox attachment, too large to cross the bridge, which the caller adopts only
    /// if it hashes to the address it asked for. The request timeout here is the usual idle limit,
    /// since a download receives data the whole time it moves.
    @objc func download(_ call: CAPPluginCall) {
        guard var request = request(for: call) else { return }
        guard let path = call.getString("path") else {
            call.reject("Missing path")
            return
        }
        request.timeoutInterval = timeout(forBody: 0)
        let destination = URL(fileURLWithPath: path)
        run(call) { done in
            self.session.downloadTask(with: request) { location, response, error in
                // URLSession deletes its file once this handler returns, so it is moved now.
                done(response, error) { http in
                    guard let location = location else { throw CocoaError(.fileNoSuchFile) }
                    try? FileManager.default.removeItem(at: destination)
                    try FileManager.default.moveItem(at: location, to: destination)
                    return ["status": http.statusCode, "sha256": try Self.sha256Hex(of: destination)]
                }
            }
        }
    }

    /// Hashed a megabyte at a time, so a large file is never held whole.
    private static func sha256Hex(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// A failure no retry fixes, as the code Android's plugin also uses (TransportRefusal in core).
    private static func refusal(of error: Error) -> String? {
        guard let code = (error as? URLError)?.code else { return nil }
        switch code {
        case .appTransportSecurityRequiresSecureConnection:
            return "https_required"
        case .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
             .serverCertificateHasBadDate, .serverCertificateNotYetValid:
            return "untrusted_certificate"
        default:
            return nil
        }
    }

    /// What a finished task resolves with, built from its HTTP response. Throwing rejects the call.
    typealias Answer = (HTTPURLResponse) throws -> PluginCallResultData

    private func run(
        _ call: CAPPluginCall,
        makeTask: (@escaping @Sendable (URLResponse?, Error?, Answer) -> Void) -> URLSessionTask
    ) {
        // A request outlives the app being left. iOS suspends an app within seconds of it going to
        // the background, which would freeze an upload partway, so each request asks for the time
        // to finish. If even that runs out, the request is stopped here and reported as
        // "interrupted", which the caller retries, rather than surfacing later as a network error
        // nobody can explain. Created before the background time is asked for, and only started
        // after, so the expiry handler always has a real task to cancel.
        let state = NSLock()
        var expired = false
        var background = UIBackgroundTaskIdentifier.invalid
        let finishBackground = {
            state.lock()
            let id = background
            background = .invalid
            state.unlock()
            if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
        }

        // Resolved from the completion handler, never waited on. The bridge dispatches EVERY
        // plugin call in the app on one serial queue, so blocking here would stall every other
        // plugin for the length of a network request. See BiometricVault's keychainQueue.
        let task = makeTask { response, error, answer in
            defer { finishBackground() }
            state.lock()
            let wasExpired = expired
            state.unlock()
            if wasExpired {
                call.reject("Bramble was closed before this finished", "interrupted")
                return
            }
            if let error = error {
                // Offline, DNS, TLS, timeout. All mean the host was not reached, so nothing
                // happened on the other end.
                call.reject(error.localizedDescription, Self.refusal(of: error))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                call.reject("The host did not answer with an HTTP response")
                return
            }
            do {
                call.resolve(try answer(http))
            } catch {
                call.reject(error.localizedDescription)
            }
        }
        let id = UIApplication.shared.beginBackgroundTask(withName: "Bramble transfer") {
            state.lock()
            expired = true
            state.unlock()
            task.cancel()
            finishBackground()
        }
        state.lock()
        background = id
        state.unlock()
        task.resume()
    }
}
