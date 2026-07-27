/*
 * Copyright (C) 2026 The Gravitee team (http://gravitee.io)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

/**
 * Argos visual testing on the UI Particles Storybook.
 *
 * The captured surface is the `storybook-static` build produced by
 * `yarn storybook:build`, which is exactly the artifact the current
 * Chromatic job uploads.
 */
const PORT = Number(process.env['ARGOS_PORT'] ?? 6104);
const STATIC_DIR = fileURLToPath(new URL('../storybook-static', import.meta.url));

const isCI = Boolean(process.env['CI']);

export default defineConfig({
  testDir: fileURLToPath(new URL('.', import.meta.url)),
  fullyParallel: true,
  forbidOnly: isCI,
  workers: isCI ? 2 : undefined,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: isCI ? [['list'], ['@argos-ci/playwright/reporter', { uploadToArgos: true }]] : [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    // Subpixel antialiasing makes screenshots depend on the host, these flags
    // only matter on CI.
    launchOptions: {
      args: ['--disable-lcd-text', '--font-render-hinting=none'],
    },
  },
  webServer: {
    // A static server that keeps the exact path: `serve` and friends turn
    // `/iframe.html` into a redirect and Storybook then never boots.
    command: `python3 -m http.server ${PORT} --directory ${STATIC_DIR}`,
    url: `http://localhost:${PORT}/iframe.html`,
    reuseExistingServer: !isCI,
    timeout: 120_000,
  },
});
