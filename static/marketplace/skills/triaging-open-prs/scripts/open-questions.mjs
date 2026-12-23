// Open questions for the user, and the run summary that lists them.
//
// The questions live in `open-questions.json` in the swarm's state directory, so a question keeps its number
// across runs: asking the same question again (the same key) returns the existing one instead of a new number,
// and a question the user answered is never asked again. The summary is written to the state directory as a file;
// the swarm never posts it to GitHub or GitLab.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from './file-lock.mjs';

export class QuestionError extends Error {}

const FILE_NAME = 'open-questions.json';

const isText = (value) => typeof value === 'string' && value.trim() !== '';

export class OpenQuestions {
  constructor(file, data) {
    this.file = file;
    this.data = data;
  }

  /** Load the questions stored in a state directory, or start an empty store. */
  static async load(dir) {
    const file = path.join(dir, FILE_NAME);
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return new OpenQuestions(file, { next: 1, questions: [] });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      throw new QuestionError(`The open questions file is not valid JSON: ${file}`);
    }
    if (!Number.isInteger(data.next) || data.next < 1 || !Array.isArray(data.questions)) {
      throw new QuestionError(`The open questions file is malformed: ${file}`);
    }
    return new OpenQuestions(file, data);
  }

  /**
   * Change the questions and save them while holding the file's lock, reading the file again under the lock.
   * Two runs that both add a question each get their own number, and neither overwrites the other's.
   * @param {string} dir the state directory
   * @param {(questions: OpenQuestions) => any} change called with the freshly loaded questions; its result is returned
   */
  static async mutate(dir, change) {
    return withFileLock(path.join(dir, `${FILE_NAME}.lock`), async ({ assertHeld }) => {
      const questions = await OpenQuestions.load(dir);
      const result = await change(questions);
      // A run that lost the lock must not write its snapshot over another run's questions.
      await assertHeld();
      await questions.save();
      return result;
    });
  }

  /**
   * Add a question, or return the one already asked under this key. A question gets the next number once and
   * keeps it for good.
   * @param {{key: string, text: string, recommendation?: string, links?: string[]}} question
   * @param {number} now
   * @returns {{question: object, created: boolean}}
   */
  add({
    key, text, recommendation = '', links = [],
  }, now) {
    if (!isText(key)) throw new QuestionError('A question needs a key that identifies it across runs');
    if (!isText(text)) throw new QuestionError('A question needs its text');
    const existing = this.data.questions.find((q) => q.key === key);
    if (existing) return { question: existing, created: false };
    const question = {
      number: this.data.next, key, text, recommendation, links, status: 'open', askedAt: new Date(now).toISOString(),
    };
    this.data.next += 1;
    this.data.questions.push(question);
    return { question, created: true };
  }

  /** Record the user's answer; the question is closed and never listed again. */
  answer(number, answer, now) {
    const question = this.data.questions.find((q) => q.number === number);
    if (!question) throw new QuestionError(`There is no question number ${number}`);
    if (!isText(answer)) throw new QuestionError('An answer cannot be empty');
    question.status = 'answered';
    question.answer = answer;
    question.answeredAt = new Date(now).toISOString();
    return question;
  }

  /** The questions still waiting for the user, in number order. */
  open() {
    return this.data.questions.filter((q) => q.status === 'open').sort((a, b) => a.number - b.number);
  }

  async save() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`);
    await rename(tmp, this.file);
  }
}

const cell = (value) => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');

/**
 * The run summary as Markdown.
 * @param {{generatedAt: string, prs?: object[], blocked?: object[], questions?: object[]}} summary
 *   `prs` lists each PR with `pr`, `route`, `action`, `status` ("done" or "proposed"), and `reason`;
 *   `blocked` lists `pr` and `reason`; `questions` are the open questions to show, each with its number.
 */
export function renderSummary({
  generatedAt, prs = [], blocked = [], questions = [],
}) {
  const lines = ['# PR swarm run summary', '', `Generated: ${generatedAt}`, ''];
  lines.push('## What was done or proposed', '');
  if (prs.length === 0) {
    lines.push('Nothing.', '');
  } else {
    lines.push('| PR | Route | Action | Status | Why |', '|---|---|---|---|---|');
    for (const p of prs) lines.push(`| ${cell(p.pr)} | ${cell(p.route)} | ${cell(p.action)} | ${cell(p.status)} | ${cell(p.reason)} |`);
    lines.push('');
  }
  lines.push('## Blocked', '');
  if (blocked.length === 0) {
    lines.push('Nothing is blocked.', '');
  } else {
    for (const b of blocked) lines.push(`- ${b.pr}: ${b.reason}`);
    lines.push('');
  }
  lines.push('## Questions for you', '');
  if (questions.length === 0) {
    lines.push('None.', '');
  } else {
    for (const q of questions) {
      lines.push(`${q.number}. ${q.text}`);
      if (q.recommendation) lines.push(`   Recommended: ${q.recommendation}`);
      for (const link of q.links ?? []) lines.push(`   ${link}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** Write the summary to `summary-<UTC timestamp>.md` in the state directory. Returns the file and the text. */
export async function writeSummary(dir, summary, now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `summary-${stamp}.md`);
  const text = renderSummary({ generatedAt: new Date(now).toISOString(), ...summary });
  await mkdir(dir, { recursive: true });
  await writeFile(file, text);
  return { file, text };
}
