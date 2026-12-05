import { defineConfig, devices } from '@playwright/test';

// Separate config for the one-shot pagination network probe so neither
// the main bot workflow (testDir ./tests), the snapshot workflow
// (testDir ./snapshot) nor the recon workflow (testDir ./recon) ever
// picks it up.
export default defineConfig({
    testDir: './netprobe',
    fullyParallel: false,
    forbidOnly: !!process.env.CI,
    retries: 0,
    workers: 1,
    reporter: 'list',
    use: {
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        video: 'retain-on-failure',
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],
});
