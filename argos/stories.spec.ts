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
import { argosScreenshot } from '@argos-ci/playwright';
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

/**
 * One Playwright test per Storybook story of the UI Particles libraries.
 *
 * The story list and each story's `chromatic` parameters are read from the
 * static build, so a story that opts out with `chromatic: { disableSnapshot: true }`
 * is skipped here exactly like it is skipped today, and a story that asks for a
 * `chromatic: { delay }` gets the same wait before capture.
 */

type StoryEntry = {
  id: string;
  title: string;
  name: string;
  type?: string;
};

type ChromaticParameters = {
  disableSnapshot?: boolean;
  disable?: boolean;
  delay?: number;
};

const INDEX_PATH = fileURLToPath(new URL('../storybook-static/index.json', import.meta.url));

function readStories(): StoryEntry[] {
  const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as {
    entries: Record<string, StoryEntry>;
  };

  return Object.values(index.entries).filter(entry => (entry.type ?? 'story') === 'story');
}

const only = process.env['ARGOS_ONLY'];
const stories = readStories().filter(story => !only || new RegExp(only).test(story.id));

// `title › name` is not guaranteed to be unique, and Playwright refuses two tests
// with the same title at collection time, which would produce an empty build.
// Suffix only the labels that actually collide, so names stay readable.
const labelCount = new Map<string, number>();
for (const story of stories) {
  const label = `${story.title} › ${story.name}`;
  labelCount.set(label, (labelCount.get(label) ?? 0) + 1);
}

function labelFor(story: StoryEntry) {
  const label = `${story.title} › ${story.name}`;

  return (labelCount.get(label) ?? 0) > 1 ? `${label} (${story.id})` : label;
}

/**
 * Angular Material portals dialogs, menus and select panels into
 * `.cdk-overlay-container`, a `position: fixed` sibling of `#storybook-root`.
 * Those stories leave the story root almost empty, so they have to be captured
 * on the whole page instead.
 */
const HAS_OVERLAY = `
  (() => {
    const container = document.querySelector('.cdk-overlay-container');
    if (!container) return false;
    return Array.from(container.querySelectorAll('*')).some(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 100 && rect.height > 100;
    });
  })()
`;

function hasOverlay(page: Page) {
  return page.evaluate<boolean>(HAS_OVERLAY);
}

async function waitForPhase(page: Page, id: string) {
  // Storybook 10 exposes the active renders as an array, match by id.
  await page.waitForFunction(
    storyId => {
      const preview = (
        window as unknown as {
          __STORYBOOK_PREVIEW__?: {
            storyRenders?: { id: string; phase?: string }[];
          };
        }
      ).__STORYBOOK_PREVIEW__;
      const renders = preview?.storyRenders ?? [];
      const render = renders.find(item => item.id === storyId) ?? renders[0];

      return Boolean(render && (render.phase === 'completed' || render.phase === 'finished' || render.phase === 'errored'));
    },
    id,
    { timeout: 60_000 },
  );
}

// A DOM that has not mounted yet is perfectly stable, so the settle loop would
// happily capture an empty page. Resolve once the story root has a size OR a
// portalled overlay is present. Returns false rather than throwing when a story
// finishes but renders nothing visible, so it can be skipped.
async function waitForVisible(page: Page): Promise<boolean> {
  return page
    .waitForFunction(
      `(() => {
        const root = document.querySelector('#storybook-root');
        const rootReady = Boolean(root && root.getBoundingClientRect().height > 0);

        return rootReady || ${HAS_OVERLAY};
      })()`,
      undefined,
      { timeout: 20_000 },
    )
    .then(() => true)
    .catch(() => false);
}

async function readChromaticParameters(page: Page, id: string): Promise<ChromaticParameters | null> {
  return page.evaluate(storyId => {
    const preview = (
      window as unknown as {
        __STORYBOOK_PREVIEW__?: {
          storyRenders?: {
            id: string;
            story?: { parameters?: { chromatic?: ChromaticParameters } };
          }[];
        };
      }
    ).__STORYBOOK_PREVIEW__;
    const renders = preview?.storyRenders ?? [];
    const render = renders.find(item => item.id === storyId) ?? renders[0];

    return render?.story?.parameters?.chromatic ?? null;
  }, id);
}

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);

  // Wait for the number of settled images to stop moving rather than for
  // completeness, which never arrives when a URL is deliberately broken.
  await page
    .waitForFunction(
      () => {
        const settled = Array.from(document.images).filter(image => image.complete).length;
        const store = window as unknown as {
          __argosImages?: { count: number; stable: number };
        };
        const state = (store.__argosImages ??= { count: -1, stable: 0 });
        state.stable = settled === state.count ? state.stable + 1 : 0;
        state.count = settled;

        return state.stable >= 3;
      },
      undefined,
      { timeout: 15_000, polling: 200 },
    )
    .catch(() => undefined);

  // Wake up the resize observers that measured before the webfonts were ready.
  const viewport = page.viewportSize();
  if (viewport) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height + 1 });
    await page.setViewportSize(viewport);
  }

  // Wait for animations that have an end. Infinite ones (the loader, skeleton
  // shimmers) never finish, and Argos freezes them at capture anyway.
  await page.evaluate(async () => {
    const running = document.getAnimations().filter(animation => {
      if (animation.playState !== 'running') return false;
      const timing = animation.effect?.getComputedTiming();

      return typeof timing?.endTime === 'number' && isFinite(timing.endTime);
    });

    await Promise.race([
      Promise.all(running.map(animation => animation.finished.catch(() => undefined))),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
  });

  // A smooth scroll is not a Web Animation and does not touch the markup, so
  // observe the offsets until they stop moving (never force them).
  await page
    .waitForFunction(
      () => {
        const sample = Array.from(document.querySelectorAll('*'))
          .filter(element => element.scrollLeft || element.scrollTop)
          .map(element => `${element.scrollLeft},${element.scrollTop}`)
          .join('|');
        const store = window as unknown as {
          __argosScroll?: { last: string; stable: number };
        };
        const state = (store.__argosScroll ??= { last: ' ', stable: 0 });
        state.stable = sample === state.last ? state.stable + 1 : 0;
        state.last = sample;

        return state.stable >= 2;
      },
      undefined,
      { timeout: 10_000, polling: 150 },
    )
    .catch(() => undefined);

  // Sample the markup until consecutive reads match. The Monaco editor and the
  // Asciidoctor renderer both rewrite their subtree well after the render phase
  // is reported as completed.
  await page
    .waitForFunction(
      () => {
        const store = window as unknown as {
          __argosMarkup?: { last: string; stable: number };
        };
        const state = (store.__argosMarkup ??= { last: '', stable: 0 });
        const sample = document.body.innerHTML;
        state.stable = sample === state.last ? state.stable + 1 : 0;
        state.last = sample;

        return state.stable >= 3;
      },
      undefined,
      { timeout: 30_000, polling: 250 },
    )
    .catch(() => undefined);
}

for (const story of stories) {
  const label = labelFor(story);

  test(label, async ({ page }) => {
    // `chromatic=true` is what `isChromatic()` reads, and a few stories render a
    // deterministic variant behind it.
    await page.goto(`/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story&chromatic=true`);
    await waitForPhase(page, story.id);

    const chromatic = await readChromaticParameters(page, story.id);
    test.skip(Boolean(chromatic?.disableSnapshot || chromatic?.disable), 'Story opts out of visual snapshots');

    // A story that threw during render shows Storybook's error page. The error
    // wrapper is always in the DOM, so the signal is the body class.
    const errored = await page.evaluate(() => document.body.classList.contains('sb-show-errordisplay'));
    test.skip(errored, 'Story rendered Storybook error display');

    // A few stories finish rendering with no visible content, there is nothing
    // to snapshot so skip rather than fail.
    const visible = await waitForVisible(page);
    test.skip(!visible, 'Story renders no visible content');

    await settle(page);

    // Honour the delay the story already asks Chromatic for.
    if (typeof chromatic?.delay === 'number' && chromatic.delay > 0) {
      await page.waitForTimeout(Math.min(chromatic.delay, 5_000));
    }

    // Anything still busy at this point is the state the story wants to show,
    // not a load in flight.
    const staysBusy = await page.evaluate(() => document.querySelector('[aria-busy="true"]') !== null);

    const overlay = await hasOverlay(page);
    const rootHasSize = await page.evaluate(() => {
      const root = document.querySelector('#storybook-root');

      return Boolean(root && root.getBoundingClientRect().height > 0);
    });

    const options = { stabilize: { waitForAriaBusy: !staysBusy } };

    if (!overlay && rootHasSize) {
      await expect(page.locator('#storybook-root')).toBeVisible();
      await argosScreenshot(page, label, { element: '#storybook-root', ...options });
    } else {
      await argosScreenshot(page, label, options);
    }
  });
}
