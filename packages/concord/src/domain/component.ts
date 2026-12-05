export interface ProducerDescriptor {
  readonly producerId: string;
  readonly enabled: boolean;
  readonly disableable: boolean;
  /** Set when the producer runs only while it is off-peak, the app is not
   * paused and the producer is enabled; cleared when it runs from boot to
   * shutdown. */
  readonly offPeakOnly: boolean;
}

export interface ConsumerConfigParameter {
  readonly key: string;
  readonly label: string;
  readonly required: boolean;
  readonly defaultValue: string;
}

export type ConsumerConfigValues = Record<string, string>;

export interface ConsumerConfigSecretParameter {
  readonly key: string;
  readonly label: string;
}

export type ConsumerConfigSecrets = Record<string, string>;

export interface ConsumerDescriptor {
  readonly consumerId: string;
  readonly enabled: boolean;
  readonly waitForOffPeak: boolean;
  readonly configParameters: readonly ConsumerConfigParameter[];
  readonly configValues: ConsumerConfigValues;
  readonly secretParameters: readonly ConsumerConfigSecretParameter[];
  readonly secretNames: readonly string[];
}
