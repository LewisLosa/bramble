// generate: a password or passphrase from core's generator, the same one the apps use. Needs no vault.

import {
	DEFAULT_GENERATOR_SETTINGS,
	generate as make,
	normalizeGeneratorSettings,
} from "@core/util/password-gen";
import { z } from "@core/zod";
import type { Context, Result } from "./context";

export const generateArgs = z.object({
	length: z.number().int().optional(),
	words: z.number().int().optional(),
	symbols: z.boolean().optional(),
	avoidAmbiguous: z.boolean().optional(),
});

export async function generate(_ctx: Context, args: z.infer<typeof generateArgs>): Promise<Result> {
	// Out-of-range values are clamped, as the apps' generator does with a stored setting.
	const settings = normalizeGeneratorSettings({
		...DEFAULT_GENERATOR_SETTINGS,
		...(args.words !== undefined && { mode: "passphrase", words: args.words }),
		...(args.length !== undefined && { length: args.length }),
		...(args.symbols !== undefined && { symbols: args.symbols }),
		...(args.avoidAmbiguous !== undefined && { avoidAmbiguous: args.avoidAmbiguous }),
	});
	const password = await make(settings);
	return { data: { password }, text: password };
}
