import { defineConfig } from '@pokit/core';
import { docs, release } from 'pok-plugins';

export default defineConfig({
  commandsDir: './commands',
  appName: 'lenses',
  plugins: [
    release({
      // `pok changeset` records changes and `pok version` consumes them.
      changesets: true,
      // The source packages remain separate private workspaces. One bundled
      // package is the complete public surface and the only publishable unit.
      packages: [
        { file: 'packages/lenses/package.json', build: 'pnpm --filter @notation/lenses run build' },
      ],
    }),
    docs({ name: 'lenses-docs' }),
  ],
});
