import { defineConfig } from 'vitest/config';

/**
 * Dovecot integration tests.
 *
 * Unlike vitest.config.integration.ts there is no globalSetup: the server is a
 * disposable container on the beelink-docker host and is managed out of band by
 * scripts/dovecot-test-server.sh. Set EMAIL_MCP_DOVECOT_TEST_HOST to enable the
 * suite; the tests skip themselves when it is unset.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/__integration__/**/*.dovecot.test.ts'],
    reporters: ['default', 'junit', 'json'],
    outputFile: {
      junit: 'reports/dovecot-results.xml',
      json: 'reports/dovecot-results.json',
    },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    maxWorkers: 1,
    minWorkers: 1,
    sequence: {
      concurrent: false,
    },
  },
});
