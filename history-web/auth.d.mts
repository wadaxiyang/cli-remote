// Local account management surface bundled into Lite. HTTP stays in the Web plugin.
export const minPasswordLength: number;
export function openAuth(ctx: { dir: string; center: string }): {
  setAccount(username: string, password: string): Promise<void>;
  close(): void;
};
