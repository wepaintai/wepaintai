import type { P2PConfig } from './types';

export const defaultConfig: P2PConfig = {
  iceServers: [
    // Google's public STUN servers
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    // Additional STUN servers for redundancy
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
  dataChannelOptions: {
    ordered: false,
    maxRetransmits: 0,
    protocol: 'paint-preview',
  },
  maxPeersForMesh: 4,
  // SFU and TURN will be configured via environment variables
  sfuUrl: undefined,
  turnUrl: undefined,
  turnUsername: undefined,
  turnCredential: undefined,
};

// Load config from Vite environment variables if available
export function loadConfig(): P2PConfig {
  const config: P2PConfig = {
    ...defaultConfig,
    iceServers: defaultConfig.iceServers.map((server) => ({ ...server })),
    dataChannelOptions: { ...defaultConfig.dataChannelOptions },
  };

  const env = import.meta.env as Record<string, string | boolean | undefined>;
  const sfuUrl = typeof env.VITE_SFU_URL === 'string' ? env.VITE_SFU_URL : undefined;
  const turnUrl = typeof env.VITE_TURN_URL === 'string' ? env.VITE_TURN_URL : undefined;
  const turnUsername =
    typeof env.VITE_TURN_USERNAME === 'string' ? env.VITE_TURN_USERNAME : undefined;
  const turnCredential =
    typeof env.VITE_TURN_CREDENTIAL === 'string' ? env.VITE_TURN_CREDENTIAL : undefined;

  if (sfuUrl) {
    config.sfuUrl = sfuUrl;
  }

  if (turnUrl) {
    config.turnUrl = turnUrl;
    config.turnUsername = turnUsername;
    config.turnCredential = turnCredential;

    // Add TURN server to ICE servers
    config.iceServers.push({
      urls: turnUrl,
      username: turnUsername,
      credential: turnCredential,
    });
  }

  return config;
}