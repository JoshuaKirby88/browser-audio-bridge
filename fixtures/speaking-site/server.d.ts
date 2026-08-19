export interface SpeakingFixtureController {
  readonly url: string;
  readonly stateDirectory: string;
  getUploads(): ReadonlyMap<string, Buffer>;
  close(): Promise<void>;
}
export function startSpeakingFixture(options?: {
  port?: number;
  stateRoot?: string;
  mode?: "blackbox" | "controlled";
  questions?: readonly [number | readonly number[], number | readonly number[]];
}): Promise<SpeakingFixtureController>;
