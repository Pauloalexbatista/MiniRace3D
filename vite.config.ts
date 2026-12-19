import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { attachRaceRoomServer, invalidateCircuitCache } from './server/raceRoomServer.mjs';
import { handleCircuitsApi } from './server/circuitsApi.mjs';

function circuitsApiPlugin(): Plugin {
  return {
    name: 'circuits-api',
    configureServer(server) {
      const circuitsDir = path.resolve(process.cwd(), 'circuits');
      const uploadedMapsDir = path.resolve(process.cwd(), 'public', 'maps');
      if (server.httpServer) {
        attachRaceRoomServer(server.httpServer, {
          circuitsDir,
        });
      }
      server.middlewares.use(async (req, res, next) => {
        try {
          const handled = await handleCircuitsApi(req, res, {
            circuitsDir,
            uploadedMapsDir,
            onCircuitsChanged: () => invalidateCircuitCache(),
          });
          if (handled) return;
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: 'Internal server error' }));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), circuitsApiPlugin()],
  server: {
    port: 5173,
    host: true,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('@dimforge/rapier3d')) return 'rapier-vendor';
            if (id.includes('@react-three')) return 'r3f-vendor';
            if (id.includes('three')) return 'three-vendor';
            if (
              id.includes('react-dom') ||
              id.includes('/react/') ||
              id.includes('\\react\\') ||
              id.includes('lucide-react')
            ) {
              return 'react-vendor';
            }
          }
        },
      },
    },
  },
});
