import { useMemo, useRef } from "react";
import { usePlatform } from "../context/PlatformContext";
import {
	createSyncEnrollment,
	type SyncEnrollment,
	type SyncEnrollmentDeps,
} from "../sync/sync-enrollment";

/**
 * createSyncEnrollment for VaultProvider, with the platform's shell. Built afresh when an input
 * changes, as they do with the active vault; the inviter's listener lives in a ref, so a rebuild
 * can't lose it.
 */
export function useSyncEnrollment(
	deps: Omit<SyncEnrollmentDeps, "shell" | "enrollUnsubRef">,
): SyncEnrollment {
	const { shell } = usePlatform();
	const enrollUnsubRef = useRef<(() => void) | null>(null);
	const {
		storage,
		syncKey,
		ensureClock,
		rotateDeviceId,
		readDecodedBlob,
		unlock,
		readEntriesPayload,
		oneGroupWriteAtATime,
	} = deps;
	return useMemo(
		() =>
			createSyncEnrollment({
				storage,
				syncKey,
				ensureClock,
				rotateDeviceId,
				readDecodedBlob,
				unlock,
				readEntriesPayload,
				oneGroupWriteAtATime,
				shell,
				enrollUnsubRef,
			}),
		[
			storage,
			syncKey,
			ensureClock,
			rotateDeviceId,
			readDecodedBlob,
			unlock,
			readEntriesPayload,
			oneGroupWriteAtATime,
			shell,
		],
	);
}
