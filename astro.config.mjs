import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://aarav.com.np',
  output: 'static',
  build: {
    format: 'file'
  }
});
