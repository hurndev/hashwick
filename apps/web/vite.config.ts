import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function resolveSeoSiteOrigin(chain: 'bch' | 'kaspa', env: Record<string, string | undefined>): string {
  const explicit = env.VITE_HASHWICK_PUBLIC_URL?.trim();
  const chainUrl = (chain === 'kaspa' ? env.VITE_HASHWICK_KASPA_URL : env.VITE_HASHWICK_BCH_URL)?.trim();
  for (const candidate of [explicit, chainUrl]) {
    if (!candidate || !/^https?:\/\//i.test(candidate)) continue;
    try {
      const parsed = new URL(candidate);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'localhost' && host !== '127.0.0.1') {
        return parsed.origin;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return chain === 'kaspa' ? 'https://kas.hashwick.org' : 'https://hashwick.org';
}

function hashwickSeoPlugin(env: Record<string, string | undefined>): Plugin {
  const chain = env.VITE_HASHWICK_CHAIN === 'kaspa' ? 'kaspa' : 'bch';
  const networkName = chain === 'kaspa' ? 'Kaspa' : 'Bitcoin Cash';
  const ticker = chain === 'kaspa' ? 'KAS' : 'BCH';
  const origin = resolveSeoSiteOrigin(chain, env);
  const replacements: Record<string, string> = {
    '%HASHWICK_SEO_TITLE%': `Hashwick - Direct Digital Goods on ${networkName}`,
    '%HASHWICK_SEO_DESCRIPTION%': `Sell and buy digital files for ${ticker} with no middleman. Random verified samples prove the file isn't junk, and an atomic swap guarantees you get the decryption key the moment the seller gets paid.`,
    '%HASHWICK_SEO_URL%': `${origin}/`,
    '%HASHWICK_SEO_IMAGE%': `${origin}/og-image.png`,
  };

  return {
    name: 'hashwick-seo-meta',
    transformIndexHtml(html) {
      let out = html;
      for (const [token, value] of Object.entries(replacements)) {
        out = out.split(token).join(value);
      }
      return out;
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  return {
    plugins: [react(), tailwindcss(), hashwickSeoPlugin(env)],
    // The crypto WASM is imported with ?url so Vite emits it content-hashed
    // (immutable caching); make sure .wasm is treated as a static asset.
    assetsInclude: ['**/*.wasm'],
    build: {
      target: 'esnext',
      chunkSizeWarningLimit: 2000,
      rollupOptions: {
        output: {
          // React rarely changes between deploys; isolating it keeps app-code
          // changes from invalidating the largest shared chunk in every cache.
          manualChunks(id) {
            if (
              id.includes('node_modules/react-dom') ||
              id.includes('node_modules/react/') ||
              id.includes('node_modules/scheduler')
            ) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
    optimizeDeps: {
      esbuildOptions: {
        target: 'esnext',
      },
    },
    server: {
      port: 5173,
      host: true,
    },
  };
});
