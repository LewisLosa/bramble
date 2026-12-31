import { useEffect, useRef, useState } from "react";
import type { Entry, LoginEntry, StrengthResult } from "../../hooks/useVault";
import type { StrengthScore } from "../../util/password-strength";
import { scorePasswords } from "../../util/score-off-thread";
import { hasLivePassword } from "../../vault/password-reuse";
import { strengthFingerprint } from "../../vault/risk-acceptance";

/**
 * Scores by entry object. An edit makes a new object, so it is scored again, and a lock drops the
 * entries and these with them: no password is held here that the vault isn't holding already.
 */
const scored = new WeakMap<LoginEntry, StrengthScore>();

const NONE: ReadonlyMap<string, StrengthScore> = new Map();

/** Fewer new scores than this aren't handed over: remembering is a whole-vault save, and scoring a
 *  few again on the next unlock costs less. They are remembered with the next batch this big. */
const REMEMBER_FROM = 100;

/** The score this device remembered for the login's password, if it is still for that password. */
function remembered(e: LoginEntry): StrengthScore | undefined {
	const memo = e.strength;
	if (!memo || memo.fingerprint !== strengthFingerprint(e.password)) return undefined;
	scored.set(e, memo.score);
	return memo.score;
}

function sameScores(a: ReadonlyMap<string, StrengthScore>, b: ReadonlyMap<string, StrengthScore>) {
	if (a.size !== b.size) return false;
	for (const [id, score] of a) if (b.get(id) !== score) return false;
	return true;
}

/**
 * zxcvbn scores of the live logins' passwords, by entry id. A score this device remembered for a
 * password is used as it is; the rest are scored off the page's thread (score-off-thread.ts) and,
 * when there are enough to be worth a save, handed to `remember`. The result arrives whole once it
 * is done. Until then the previous scores stand.
 */
export function usePasswordScores(
	entries: readonly Entry[],
	remember?: (results: StrengthResult[]) => void,
): ReadonlyMap<string, StrengthScore> {
	const [scores, setScores] = useState(NONE);
	const rememberRef = useRef(remember);
	rememberRef.current = remember;
	// Scores still being made, by entry object. A change that lands meanwhile (a breach mark, a
	// sync, an edit) waits for them instead of scoring the same logins again, so a vault that keeps
	// changing still finishes.
	const pending = useRef(
		new WeakMap<LoginEntry, { score: Promise<StrengthScore>; ended: AbortSignal }>(),
	);
	// The batches being scored. One whose logins are all gone (a lock, another vault) is ended there.
	const batches = useRef(new Set<{ logins: LoginEntry[]; leave: AbortController }>());

	useEffect(() => {
		const all = batches.current;
		return () => {
			for (const batch of all) batch.leave.abort();
			all.clear();
		};
	}, []);

	useEffect(() => {
		const live = new Set(entries);
		for (const batch of batches.current) {
			if (batch.logins.some((e) => live.has(e))) continue;
			batch.leave.abort();
			batches.current.delete(batch);
		}
		let current = true;
		const known = new Map<string, StrengthScore>();
		const waits: Promise<unknown>[] = [];
		const todo: LoginEntry[] = [];
		for (const e of entries) {
			if (!hasLivePassword(e)) continue;
			const score = scored.get(e) ?? remembered(e);
			const coming = pending.current.get(e);
			if (score !== undefined) known.set(e.id, score);
			// One whose batch was ended (it left the list and came back) is scored again.
			else if (coming && !coming.ended.aborted)
				waits.push(coming.score.then((s) => known.set(e.id, s)));
			else todo.push(e);
		}
		const publish = () => setScores((prev) => (sameScores(prev, known) ? prev : known));
		if (todo.length > 0) {
			// Several logins sharing a password are scored once.
			const passwords = [...new Set(todo.map((e) => e.password))];
			const own = { logins: todo, leave: new AbortController() };
			batches.current.add(own);
			const batch = scorePasswords(passwords, { signal: own.leave.signal }).then(
				(s) => new Map(passwords.map((p, i) => [p, s[i] as StrengthScore])),
			);
			const done = () => batches.current.delete(own);
			batch.then(done, done);
			batch.then(
				(byPassword) =>
					todo.length >= REMEMBER_FROM &&
					rememberRef.current?.(
						todo.map((e) => ({
							id: e.id,
							password: e.password,
							score: byPassword.get(e.password) as StrengthScore,
						})),
					),
				() => {},
			);
			for (const e of todo) {
				const coming = batch.then((byPassword) => {
					const s = byPassword.get(e.password) as StrengthScore;
					scored.set(e, s);
					return s;
				});
				const mine = { score: coming, ended: own.leave.signal };
				pending.current.set(e, mine);
				// Settled either way: a batch that failed is tried again by the next change. Only its
				// own record is cleared, never a newer batch's for the same login.
				const settle = () => {
					if (pending.current.get(e) === mine) pending.current.delete(e);
				};
				coming.then(settle, settle);
				waits.push(coming.then((s) => known.set(e.id, s)));
			}
		}
		if (waits.length === 0) {
			publish();
			return;
		}
		Promise.all(waits).then(
			() => {
				if (current) publish();
			},
			() => {
				// Ended, or the estimator failed to load: the list shows no strength, as before it had any.
			},
		);
		return () => {
			current = false;
		};
	}, [entries]);

	return scores;
}
