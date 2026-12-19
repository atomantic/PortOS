// SDK-interface doubles for offline Messages tests. The live runtime smoke loads the pinned packages instead.
export class FixtureTelegramRpcError extends Error {
  constructor(code, text) {
    super(text);
    this.code = code;
    this.text = text;
  }

  static is(error) { return error instanceof FixtureTelegramRpcError; }

  static fromTl({ errorCode, errorMessage }) {
    const error = new FixtureTelegramRpcError(errorCode, errorMessage);
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(errorMessage);
    if (flood) error.seconds = Number(flood[1]);
    return error;
  }
}

export const telegramSdkFixture = {
  tl: { RpcError: FixtureTelegramRpcError },
  MemoryStorage: class MemoryStorage {},
};

export const whatsappSdkFixture = {
  BufferJSON: {
    replacer: (_key, value) => value?.type === 'Buffer' && Array.isArray(value.data)
      ? { type: 'Buffer', data: Buffer.from(value.data).toString('base64') } : value,
    reviver: (_key, value) => value?.type === 'Buffer' ? Buffer.from(value.data, 'base64') : value,
  },
  initAuthCreds: () => ({ noiseKey: { private: Buffer.from('fixture-private') } }),
  proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } },
  DisconnectReason: { restartRequired: 515, loggedOut: 401 },
  DEFAULT_CONNECTION_CONFIG: { logger: { child: (_tags, options) => options } },
};
