import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      BOT_TOKEN: '123456789:local-test-token-without-network',
      ACTIVATION_PROVIDER: 'disabled',
      PRICE_STARS: '40',
    },
  },
});
