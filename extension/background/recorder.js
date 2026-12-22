/**
 * Keep the timeline light: uploads carry base64 file bytes and execute_js can carry large code.
 * Files are reduced to name/type/size; any other long string is truncated.
 */
export function compactArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'files' && Array.isArray(v)) {
      out.files = v.map((f) => ({ name: f?.name, type: f?.type, size: f?.base64 ? Math.floor((f.base64.length * 3) / 4) : 0 }));
    } else if (typeof v === 'string' && v.length > 2000) {
      out[k] = v.slice(0, 2000) + '…';
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Action Timeline Recorder, Token-Savings Telemetry, and Playwright Exporter.
 * Pure ESM (zero browser-only globals) so it can be unit-tested in Node too!
 */
export class ActionRecorder {
  constructor({ maxEntries = 200 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = [];
    this.metrics = {
      totalActions: 0,
      failedActions: 0,
      totalLatencyMs: 0,
      tokensSaved: 0,
      batchStepsCollapsed: 0,
    };
  }

  record(entry) {
    const item = {
      id: `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      tool: entry.tool,
      tabId: entry.tabId ?? null,
      domain: entry.domain || '',
      summary: entry.summary || entry.tool,
      target: entry.target || '',
      args: compactArgs(entry.args),
      ok: entry.ok !== false,
      error: entry.error || '',
      durationMs: entry.durationMs || 0,
      savedTokens: entry.savedTokens || 0,
      savedPercent: entry.savedPercent || 0,
      batchSteps: entry.batchSteps || 0,
    };

    this.entries.unshift(item);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }

    this.metrics.totalActions++;
    if (!item.ok) this.metrics.failedActions++;
    this.metrics.totalLatencyMs += item.durationMs;
    this.metrics.tokensSaved += item.savedTokens;
    if (item.batchSteps > 1) {
      this.metrics.batchStepsCollapsed += item.batchSteps - 1;
    }

    return item;
  }

  clear() {
    this.entries = [];
    this.metrics = {
      totalActions: 0,
      failedActions: 0,
      totalLatencyMs: 0,
      tokensSaved: 0,
      batchStepsCollapsed: 0,
    };
  }

  getSummary() {
    const avgMs =
      this.metrics.totalActions > 0
        ? Math.round(this.metrics.totalLatencyMs / this.metrics.totalActions)
        : 0;
    return {
      metrics: { ...this.metrics, avgLatencyMs: avgMs },
      entries: this.entries.slice(0, 80),
    };
  }

  /**
   * Export recorded chronological actions as a clean, runnable Playwright test script!
   */
  exportPlaywrightScript() {
    const chronological = this.entries.slice().reverse().filter((e) => e.ok);
    const lines = [
      "import { test, expect } from '@playwright/test';",
      '',
      "test('Brisktab recorded browser flow', async ({ page }) => {",
    ];

    const emitStep = (tool, args) => {
      if (tool === 'navigate' && args?.url && !['back', 'forward', 'reload'].includes(args.url)) {
        lines.push(`  await page.goto(${JSON.stringify(args.url)});`);
      } else if (tool === 'navigate' && args?.url === 'back') {
        lines.push('  await page.goBack();');
      } else if (tool === 'navigate' && args?.url === 'reload') {
        lines.push('  await page.reload();');
      } else if (tool === 'click') {
        if (args?.selector) {
          lines.push(`  await page.locator(${JSON.stringify(args.selector)}).click();`);
        } else if (args?.x !== undefined && args?.y !== undefined) {
          lines.push(`  await page.mouse.click(${args.x}, ${args.y});`);
        } else if (args?.ref) {
          lines.push(`  // Clicked element ref ${args.ref}`);
        }
      } else if (tool === 'type_text' || tool === 'type') {
        if (args?.selector) {
          lines.push(`  await page.locator(${JSON.stringify(args.selector)}).fill(${JSON.stringify(args.text || '')});`);
        } else {
          lines.push(`  await page.keyboard.type(${JSON.stringify(args?.text || '')});`);
        }
        if (args?.press_enter) lines.push("  await page.keyboard.press('Enter');");
      } else if (tool === 'press_key') {
        const times = Math.max(1, Number(args?.repeat) || 1);
        for (let i = 0; i < Math.min(times, 20); i++) {
          lines.push(`  await page.keyboard.press(${JSON.stringify(args?.key || 'Enter')});`);
        }
      } else if (tool === 'drag') {
        const from = args?.from_selector || args?.selector;
        const to = args?.to_selector;
        if (from && to) {
          lines.push(`  await page.locator(${JSON.stringify(from)}).dragTo(page.locator(${JSON.stringify(to)}));`);
        } else {
          lines.push(`  // Dragged ${args?.from_ref || 'point'} -> ${args?.to_ref || 'point'}`);
        }
      } else if (tool === 'upload_file') {
        if (args?.selector && Array.isArray(args?.paths) && args.paths.length) {
          lines.push(`  await page.locator(${JSON.stringify(args.selector)}).setInputFiles(${JSON.stringify(args.paths)});`);
        } else {
          lines.push(`  // Uploaded ${(args?.files || []).map((f) => f.name).join(', ')}`);
        }
      } else if (tool === 'select_option' || tool === 'select') {
        if (args?.selector) {
          lines.push(`  await page.locator(${JSON.stringify(args.selector)}).selectOption(${JSON.stringify(args.value || '')});`);
        }
      } else if (tool === 'wait_for') {
        if (args?.selector) {
          lines.push(`  await page.locator(${JSON.stringify(args.selector)}).waitFor({ state: ${JSON.stringify(args.state || 'visible')} });`);
        } else if (args?.text) {
          lines.push(`  await expect(page.getByText(${JSON.stringify(args.text)})).toBeVisible();`);
        }
      } else if (tool === 'batch_actions' && Array.isArray(args?.actions)) {
        lines.push('  // --- Batched actions ---');
        for (const step of args.actions) {
          emitStep(step.action, step);
        }
      }
    };

    for (const entry of chronological) {
      emitStep(entry.tool, entry.args);
    }

    lines.push('});', '');
    return lines.join('\n');
  }
}
