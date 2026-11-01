// Project: issue-labler
// File: tests/workflow/command-injection.test.ts
// LastEdited: 2026-11-01T15:10:00Z
// Editor: Cursor Grok 4.7
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';

interface WorkflowStep {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}

interface WorkflowJob {
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface WorkflowFile {
  permissions?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

function loadWorkflow(): WorkflowFile {
  const workflowPath = path.join(process.cwd(), '.github/workflows/auto-label-issues.yml');
  return yaml.load(readFileSync(workflowPath, 'utf8')) as WorkflowFile;
}

function labelIssueStep(workflow: WorkflowFile): WorkflowStep {
  const step = workflow.jobs['label-issue'].steps?.find(
    (candidate) => candidate.name === 'Parse and apply labels based on issue content'
  );
  if (!step || !step.run || !step.env) {
    throw new Error('label-issue step is missing its run script or env block');
  }
  return step;
}

describe('issue title command injection', () => {
  const workflow = loadWorkflow();

  it('passes untrusted issue fields through the environment', (): void => {
    const step = labelIssueStep(workflow);
    const run = step.run as string;

    expect(run).not.toContain('${{ github.event.issue.title }}');
    expect(run).not.toContain('${{ github.event.issue.body }}');
    expect(run).not.toContain('${{ github.event.issue.number }}');
    expect(step.env?.ISSUE_TITLE).toBe('${{ github.event.issue.title }}');
    expect(step.env?.ISSUE_BODY).toBe('${{ github.event.issue.body }}');
    expect(step.env?.ISSUE_NUMBER).toBe('${{ github.event.issue.number }}');
    expect(step.env?.GITHUB_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(workflow.jobs['label-issue'].permissions).toEqual({ issues: 'write' });
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('keeps event payload expressions out of every run script', (): void => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.run) {
          continue;
        }
        expect(step.run).not.toContain('${{ github.event.');
      }
    }
  });

  it('treats shell syntax in the issue title and body as text', (): void => {
    const step = labelIssueStep(workflow);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'issue-labler-injection-'));
    const bin = path.join(dir, 'bin');
    const titleSentinel = path.join(dir, 'title-pwned');
    const bodySentinel = path.join(dir, 'body-pwned');
    const ghLog = path.join(dir, 'gh.log');
    const title = `frontend $(touch ${titleSentinel})`;
    const body = '`touch ' + bodySentinel + '`';

    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'gh'),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_LOG"\n',
      { mode: 0o755 }
    );

    try {
      const output = execFileSync('bash', ['-c', step.run as string], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
          GH_LOG: ghLog,
          ISSUE_TITLE: title,
          ISSUE_BODY: body,
          ISSUE_NUMBER: '42',
          GITHUB_TOKEN: 'test-token'
        }
      });

      expect(existsSync(titleSentinel)).toBe(false);
      expect(existsSync(bodySentinel)).toBe(false);
      expect(output).toContain(`Title: ${title}`);
      expect(output).toContain('Analyzing issue: 42');

      const ghOutput = readFileSync(ghLog, 'utf8');
      expect(ghOutput).toContain('issue edit 42');
      expect(ghOutput).toContain('Client Side');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
