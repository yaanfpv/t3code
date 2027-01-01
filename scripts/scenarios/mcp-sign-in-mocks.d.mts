export declare const startMocks: () => Promise<{
  readonly base: string;
  /** Makes every sign-in so far unusable, and its refresh answer `invalid_grant`. */
  readonly endGrants: () => void;
  /** Approves a sign-in and returns the address the browser would land on. */
  readonly approve: (url: string) => Promise<string>;
  /** The address the browser landed on once it approved the last sign-in. */
  readonly approvedInBrowser: () => Promise<string>;
  readonly close: () => void;
}>;
export declare const pause: (milliseconds: number) => Promise<void>;
export declare const prepareAgentHome: (home: string, agent: string, base: string) => void;
export declare const processes: () => {
  readonly job: string | null;
  readonly agent: string | null;
};
