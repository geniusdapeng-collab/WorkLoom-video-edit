export function live2dAssets(): {
  readonly name: string;
  configResolved(config: { publicDir: string }): void;
  configureServer(server: { middlewares: unknown }): void;
  configurePreviewServer(server: { middlewares: unknown }): void;
  writeBundle(output: { dir?: string }): void;
};
