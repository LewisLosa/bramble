# Define virtual NGINX hosts brmbx.example.com (mailbox service) and
# brrel.example.com (relay service).
#
# Make sure to change host names, log file and TLS certificate/key
# to meet your own requirements, then include this file from your
# configuration.nix.
{ config, lib, ... }:
let
  extraCfg = ''
    access_log off;
    gzip off;
  '';
  tlsCert = "/path/to/fullchain.pem";
  tlsKey = "/path/to/privkey.pem";
in
{
  services.nginx = {
    enable = true;
    # Upstream configurations use the ports defined in systemd service environments
    upstreams."brmbx".servers = {
      "localhost:${config.systemd.services."bramble-mailbox".environment.PORT}" = { };
    };
    upstreams."brrel".servers = {
      "localhost:${config.systemd.services."bramble-relay".environment.PORT}" = { };
    };

    # Bramble mailbox service
    virtualHosts."brmbx.example.com" = {
      sslCertificate = tlsCert;
      sslCertificateKey = tlsKey;
      forceSSL = true;
      extraConfig = lib.concatLines [
        extraCfg
        "client_max_body_size 100m;"
      ];
      locations."/" = {
        proxyPass = "http://brmbx";
        recommendedProxySettings = true;
      };
    };

    # Bramble signaling relay
    virtualHosts."brrel.example.com" = {
      sslCertificate = tlsCert;
      sslCertificateKey = tlsKey;
      forceSSL = true;
      extraConfig = extraCfg;
      locations."/" = {
        proxyPass = "http://brrel";
        proxyWebsockets = true;
        recommendedProxySettings = true;
      };
    };
  };
}
