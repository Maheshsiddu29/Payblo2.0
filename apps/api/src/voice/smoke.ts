import { runElevenLabsSmoke } from "./elevenlabs.ts";

/**
 * Runs the credential check when this file is the process entry.
 *
 * Inputs: none. Reads ELEVENLABS_SMOKE and the ElevenLabs settings.
 *
 * Returns: nothing.
 *
 * Errors: None. A rejected credential sets a non-zero exit code.
 */
async function main(): Promise<void> {
  await runElevenLabsSmoke();
}

await main();
