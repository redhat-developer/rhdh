export interface Config {
  dynamicPlugins?: {
    frontend?: {
      compressionDictionary?: {
        /**
         * Enable HTTP Compression Dictionary Transport for dynamic frontend plugin assets.
         * @default false
         */
        enabled?: boolean;
        /**
         * Per-asset-class corpus byte cap for dictionary construction. A class
         * whose corpus exceeds it serves without a dictionary (reported as a
         * startup warning).
         * @default 268435456
         */
        maxCorpusBytes?: number;
        /**
         * Number of corpus members sampled per asset class for the savings
         * gate. At or above the class's member count the gate is exact;
         * beyond it, savings are extrapolated — both directions fail to
         * suppressing the dictionary.
         * @default 32
         */
        gateSampleSize?: number;
        /**
         * Deadline in milliseconds the preload script waits for gate URLs
         * (the dictionary build settles them; scan time scales with fleet
         * size). Gates not settled by the deadline are dropped from the
         * served script (reported as a startup warning). The deadline is
         * a wait bound, not a delay: settled gates are served as soon as
         * the build finishes.
         * @default 10000
         */
        contributionTimeoutMs?: number;
      };
    };
  };
}
