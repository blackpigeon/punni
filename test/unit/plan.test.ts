import { describe, it, expect } from 'vitest';
import { parsePlan, planToMarkdown, type Plan } from '../../src/modes/plan.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const VALID_PLAN: Plan = {
    title:   'Add dark-mode toggle',
    context: 'The extension uses VS Code theme variables. No existing toggle exists.',
    steps: [
        {
            id:            '1',
            description:   'Add `darkMode` setting to Settings.ts',
            files_touched: ['src/config/Settings.ts'],
            verification:  '`getSettings().darkMode` is accessible without TypeScript errors',
        },
        {
            id:            '2',
            description:   'Update webview CSS to respond to `prefers-color-scheme`',
            files_touched: ['src/extension.ts'],
            verification:  'Toggling OS theme changes the webview appearance',
        },
    ],
    risks:           ['VS Code webview CSP may block inline style changes'],
    open_questions:  ['Should the toggle persist across sessions?'],
};

const VALID_JSON = JSON.stringify(VALID_PLAN);

// ── parsePlan — happy path ────────────────────────────────────────────────────

describe('parsePlan — happy path', () => {
    it('parses a valid JSON string', () => {
        const result = parsePlan(VALID_JSON);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.plan.title).toBe('Add dark-mode toggle');
        expect(result.plan.steps).toHaveLength(2);
        expect(result.plan.steps[0].id).toBe('1');
        expect(result.plan.steps[1].files_touched).toContain('src/extension.ts');
    });

    it('strips leading ```json fence', () => {
        const fenced = '```json\n' + VALID_JSON + '\n```';
        const result = parsePlan(fenced);
        expect(result.ok).toBe(true);
    });

    it('strips leading ``` fence without language tag', () => {
        const fenced = '```\n' + VALID_JSON + '\n```';
        const result = parsePlan(fenced);
        expect(result.ok).toBe(true);
    });

    it('handles empty risks and open_questions arrays', () => {
        const plan = { ...VALID_PLAN, risks: [], open_questions: [] };
        const result = parsePlan(JSON.stringify(plan));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.plan.risks).toHaveLength(0);
        expect(result.plan.open_questions).toHaveLength(0);
    });

    it('handles empty steps array', () => {
        const plan = { ...VALID_PLAN, steps: [] };
        const result = parsePlan(JSON.stringify(plan));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.plan.steps).toHaveLength(0);
    });

    it('handles empty files_touched on a step', () => {
        const plan: Plan = {
            ...VALID_PLAN,
            steps: [{ id: '1', description: 'Do something', files_touched: [], verification: 'It works' }],
        };
        const result = parsePlan(JSON.stringify(plan));
        expect(result.ok).toBe(true);
    });
});

// ── parsePlan — failure / repair path ────────────────────────────────────────

describe('parsePlan — failure cases', () => {
    it('returns error for completely invalid JSON', () => {
        const result = parsePlan('this is not json at all');
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toMatch(/JSON/i);
    });

    it('returns error for truncated JSON', () => {
        const result = parsePlan(VALID_JSON.slice(0, 40));
        expect(result.ok).toBe(false);
    });

    it('returns error when title is missing', () => {
        const { title: _t, ...noTitle } = VALID_PLAN;
        const result = parsePlan(JSON.stringify(noTitle));
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain('schema');
    });

    it('returns error when context is missing', () => {
        const { context: _c, ...noCtx } = VALID_PLAN;
        const result = parsePlan(JSON.stringify(noCtx));
        expect(result.ok).toBe(false);
    });

    it('returns error when steps is not an array', () => {
        const bad = { ...VALID_PLAN, steps: 'not an array' };
        const result = parsePlan(JSON.stringify(bad));
        expect(result.ok).toBe(false);
    });

    it('returns error when a step is missing id', () => {
        const bad = {
            ...VALID_PLAN,
            steps: [{ description: 'No id', files_touched: [], verification: 'ok' }],
        };
        const result = parsePlan(JSON.stringify(bad));
        expect(result.ok).toBe(false);
    });

    it('returns error when a step is missing verification', () => {
        const bad = {
            ...VALID_PLAN,
            steps: [{ id: '1', description: 'No verify', files_touched: [] }],
        };
        const result = parsePlan(JSON.stringify(bad));
        expect(result.ok).toBe(false);
    });

    it('returns error when risks is not an array', () => {
        const bad = { ...VALID_PLAN, risks: 'string risk' };
        const result = parsePlan(JSON.stringify(bad));
        expect(result.ok).toBe(false);
    });

    it('returns error for an empty string', () => {
        const result = parsePlan('');
        expect(result.ok).toBe(false);
    });

    it('returns error for a plain number', () => {
        const result = parsePlan('42');
        expect(result.ok).toBe(false);
    });
});

// ── planToMarkdown ────────────────────────────────────────────────────────────

describe('planToMarkdown', () => {
    it('produces a h1 title', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('# Add dark-mode toggle');
    });

    it('includes context section', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('## Context');
        expect(md).toContain(VALID_PLAN.context);
    });

    it('produces - [ ] checkboxes for each step', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('- [ ]');
        const checkCount = (md.match(/- \[ \]/g) ?? []).length;
        // 2 steps + 1 open_question checkbox = 3
        expect(checkCount).toBe(3);
    });

    it('lists files_touched under each step', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('src/config/Settings.ts');
    });

    it('includes risks section when present', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('## Risks');
        expect(md).toContain('VS Code webview CSP');
    });

    it('omits risks section when empty', () => {
        const md = planToMarkdown({ ...VALID_PLAN, risks: [] });
        expect(md).not.toContain('## Risks');
    });

    it('includes open questions as checkboxes', () => {
        const md = planToMarkdown(VALID_PLAN);
        expect(md).toContain('## Open Questions');
        expect(md).toContain('- [ ] Should the toggle persist');
    });

    it('omits open questions section when empty', () => {
        const md = planToMarkdown({ ...VALID_PLAN, open_questions: [] });
        expect(md).not.toContain('## Open Questions');
    });
});
