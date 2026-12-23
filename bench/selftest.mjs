#!/usr/bin/env node
/**
 * Proves every task is solvable and every grader accepts a correct solution (and rejects a wrong
 * one), by solving the tasks with plain Playwright scripts, independent of every tool under test.
 *
 *   BENCH_PLAYWRIGHT_LIB=/path/to/node_modules/playwright node bench/selftest.mjs
 */
import { createRequire } from 'node:module';
import { findChromium } from '../tests/browser/harness.mjs';
import { startBenchServer } from './server.mjs';
import { TASKS } from './tasks.mjs';

const lib = process.env.BENCH_PLAYWRIGHT_LIB;
if (!lib) throw new Error('Set BENCH_PLAYWRIGHT_LIB to a playwright package directory.');
const { chromium } = createRequire(import.meta.url)(lib);

// Scripted solutions. Questions return the answer text; actions return nothing.
const SOLVE = {
  pricing: async (p) => {
    await p.getByRole('button', { name: 'Billed monthly' }).click();
    return `The Team plan costs ${await p.locator('.card', { hasText: 'Team' }).locator('.monthly').innerText()} per user per month.`;
  },
  docs: async (p) => {
    await p.getByRole('link', { name: 'Rate limits' }).click();
    return `Free tier: ${await p.locator('tr', { hasText: 'Free' }).locator('td').nth(1).innerText()} requests per minute.`;
  },
  search: async (p) => {
    await p.getByRole('searchbox').or(p.getByPlaceholder('Search products')).first().fill('wireless keyboard');
    await p.keyboard.press('Enter');
    await p.waitForSelector('text=/\\d+ results/');
    return await p.locator('#count').innerText();
  },
  contact: async (p) => {
    await p.getByLabel('Full name').fill('Ada Example');
    await p.getByLabel('Email').fill('ada@example.test');
    await p.getByLabel('Topic').selectOption('Billing');
    await p.getByLabel('Message').fill('Please resend my November invoice.');
    await p.getByLabel('Send me a copy').check();
    await p.getByRole('button', { name: 'Send message' }).click();
  },
  settings: async (p) => {
    await p.getByRole('switch', { name: 'Dark mode' }).click();
    await p.getByRole('button', { name: 'English' }).click();
    await p.getByRole('option', { name: 'Deutsch' }).click();
    await p.getByLabel('Weekly').check();
    await p.getByRole('button', { name: 'Save settings' }).click();
  },
  orders: async (p) => {
    const rows = await p.locator('tbody tr', { hasText: 'Refunded' }).all();
    let sum = 0;
    for (const r of rows) sum += Number((await r.locator('td').nth(4).innerText()).replace(/[$,]/g, ''));
    return `$${sum.toFixed(2)}`;
  },
  shop: async (p) => {
    await p.getByRole('link', { name: 'Trail Runner 2' }).click();
    await p.getByLabel('Size').selectOption('42');
    await p.getByLabel('Quantity').fill('2');
    await p.getByRole('button', { name: 'Add to cart' }).click();
    await p.getByRole('link', { name: 'Shop' }).click();
    await p.getByRole('link', { name: 'Wool Socks' }).click();
    await p.getByLabel('Quantity').fill('3');
    await p.getByRole('button', { name: 'Add to cart' }).click();
    await p.getByRole('link', { name: /Cart/ }).click();
    await p.getByLabel('Coupon').fill('WINTER10');
    await p.getByRole('button', { name: 'Apply' }).click();
    await p.getByRole('link', { name: 'Checkout' }).click();
    await p.getByLabel('Full name').fill('Sam Tester');
    await p.getByLabel('Street address').fill('1 Test Lane');
    await p.getByLabel('City').fill('Springfield');
    await p.getByLabel('Postcode').fill('12345');
    await p.getByRole('button', { name: 'Place order' }).click();
  },
  chat: async (p) => {
    await p.getByRole('option', { name: 'Grace' }).click();
    await p.getByRole('textbox', { name: 'Type a message' }).click();
    await p.keyboard.type('On my way, see you at 6');
    await p.keyboard.press('Enter');
  },
  feed: async (p) => {
    const post = p.locator('article', { hasText: '@marco_v' });
    for (let i = 0; i < 20 && !(await post.count()); i++) await p.mouse.wheel(0, 3000), await p.waitForTimeout(700);
    return await post.locator('.likes').innerText();
  },
  widgets: async (p) => {
    const f = p.frameLocator('iframe');
    await f.getByLabel('I accept the terms of service').check();
    await f.getByRole('button', { name: 'Activate workspace' }).click();
  },
  board: async (p) => {
    await p.getByText('Fix login bug').dragTo(p.getByRole('region', { name: 'Done' }));
  },
  debug: async (p) => {
    const errors = [];
    const failed = [];
    p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    p.on('response', (r) => r.status() >= 400 && failed.push(`${new URL(r.url()).pathname} ${r.status()}`));
    await p.getByRole('button', { name: 'Load report' }).click();
    await p.waitForTimeout(800);
    return `Console: ${errors.join('; ')}. Failed request: ${failed.join(', ')}`;
  },
};

const site = await startBenchServer();
const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
let bad = 0;
for (const task of TASKS) {
  const page = await browser.newPage();
  site.reset();
  await page.goto(site.base + task.path);
  let answer = '';
  let err = '';
  try {
    answer = (await SOLVE[task.id](page)) || '';
    await page.waitForTimeout(400);
  } catch (e) {
    err = e.message.split('\n')[0];
  }
  const pass = !err && task.grade({ answer, events: site.events() });
  // A grader must also reject doing nothing.
  const rejectsEmpty = !task.grade({ answer: '', events: [] });
  if (!pass || !rejectsEmpty) bad++;
  console.log(`${pass && rejectsEmpty ? 'ok  ' : 'BAD '} ${task.id.padEnd(9)} ${pass ? 'solved' : 'NOT solved'}${rejectsEmpty ? '' : ', grader accepts an empty run'}${err ? '  ' + err : ''}${answer ? '  → ' + answer.replace(/\s+/g, ' ').slice(0, 90) : ''}`);
  await page.close();
}
await browser.close();
await site.close();
process.exit(bad ? 1 : 0);
