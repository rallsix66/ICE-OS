export const BIGSELLER_LOGIN_WIDTH = 1120;
export const BIGSELLER_LOGIN_HEIGHT = 720;

export type BigSellerLoginInput =
  | { kind: 'pointer'; action: 'down' | 'move' | 'up'; x: number; y: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string }
  | { kind: 'scroll'; deltaY: number };

export type BigSellerLoginCommand =
  | { type: 'frame' | 'finish' | 'close' }
  | { type: 'input'; event: BigSellerLoginInput };

export interface BigSellerLoginReply {
  state: 'waiting' | 'success' | 'mismatch' | 'busy' | 'expired' | 'error' | 'closed';
  image?: string;
  message?: string;
  ready?: boolean;
}
