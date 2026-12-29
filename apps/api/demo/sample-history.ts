import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentDriver, AgentEvent, AgentRunInput } from '../src/agents/driver.js';

/**
 * Past work of the demo organisation, so that the usage, audit and activity pages have
 * something to show. The people, conversations and costs are made up, and every one of these
 * conversations says so in its first line.
 */

export interface SampleRun {
  /** Key of the workspace it happened in (see seed.ts). */
  workspace: string;
  daysAgo: number;
  /** UTC hour. */
  hour: number;
  model: 'opus' | 'sonnet' | 'haiku';
  prompt: string;
  /** A file of the project the answer is about; really read, so the conversation shows its content. */
  file: string;
  answer: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

const NOTICE = 'Demo mode: sample conversation, written for the demo. No AI model ran, and the cost is made up.';

/** Plays back one prepared conversation per run; the seeding sets `next` before it starts one. */
export class SampleDriver implements AgentDriver {
  next: SampleRun | undefined;

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const sample = this.next;
    if (!sample) throw new Error('No sample conversation was prepared');
    const file = path.join(input.cwd, ...sample.file.split('/'));
    const toolUseId = `sample_${randomUUID()}`;
    yield { kind: 'session', sdkSessionId: `sample-${randomUUID()}` };
    yield { kind: 'text', text: NOTICE };
    yield { kind: 'tool_use', toolUseId, name: 'Read', input: { file_path: file } };
    yield { kind: 'tool_result', toolUseId, isError: false, output: await readFile(file, 'utf8') };
    yield { kind: 'text', text: sample.answer };
    yield {
      kind: 'result', isError: false, subtype: 'success', text: 'Done', durationMs: 20_000 + sample.outputTokens * 9,
      costUsd: sample.costUsd, inputTokens: sample.inputTokens, outputTokens: sample.outputTokens,
    };
  }
}

/** Oldest first: ids and dates must rise together. */
export const SAMPLE_RUNS: SampleRun[] = [
  { workspace: 'portal-priya', daysAgo: 27, hour: 9, model: 'opus', prompt: 'How do we decide that a bill is overdue?', file: 'src/bills.js',
    answer: 'overdueBills keeps every bill without a payment date whose due date is before today. Dates are compared as text, which is safe because they are ISO days.', costUsd: 0.31, inputTokens: 38_200, outputTokens: 4_700 },
  { workspace: 'locator-jonas', daysAgo: 26, hour: 13, model: 'sonnet', prompt: 'Explain the distance calculation to a new developer', file: 'src/distance.js',
    answer: 'It is the haversine formula: the distance along the surface of a sphere with the radius of the Earth. Good to about half a percent, which is plenty for finding a store.', costUsd: 0.12, inputTokens: 21_900, outputTokens: 3_100 },
  { workspace: 'portal-mei', daysAgo: 25, hour: 8, model: 'sonnet', prompt: 'Customers say they are signed out too early. Where is that decided?', file: 'src/session.js',
    answer: 'isExpired compares the last activity with SESSION_MINUTES, which is 20. Nothing updates lastSeen while someone fills in a long form, so typing does not count as activity.', costUsd: 0.18, inputTokens: 30_400, outputTokens: 4_100 },
  { workspace: 'portal-priya', daysAgo: 22, hour: 10, model: 'opus', prompt: 'Plan a reminder e-mail for bills that are a week overdue', file: 'src/bills.js',
    answer: 'Plan: 1. Add a minimum number of days to overdueBills, 0 by default. 2. Call it with 7 in the nightly job. 3. Remember which reminder was sent, so nobody gets it twice.', costUsd: 0.86, inputTokens: 96_300, outputTokens: 14_800 },
  { workspace: 'locator-jonas', daysAgo: 21, hour: 14, model: 'haiku', prompt: 'What does nearestStores return when there are fewer than three stores?', file: 'src/nearest.js',
    answer: 'All of them. slice(0, limit) never fails on a shorter list, so two stores give two results and an empty list gives an empty list.', costUsd: 0.02, inputTokens: 11_200, outputTokens: 900 },
  { workspace: 'checkout-priya', daysAgo: 20, hour: 9, model: 'sonnet', prompt: 'Is the README still right about how to run the tests?', file: 'README.md',
    answer: 'Yes. npm test runs node --test, and there is nothing to install first.', costUsd: 0.05, inputTokens: 12_600, outputTokens: 1_000 },
  { workspace: 'reminders-jonas', daysAgo: 18, hour: 11, model: 'opus', prompt: 'A patient with an 8:00 appointment got only one reminder. Why?', file: 'src/schedule.js',
    answer: 'Two hours before 8:00 is 6:00, which counts as night, and reminderTimes drops it instead of moving it. The reminder two days before still goes out.', costUsd: 0.44, inputTokens: 49_100, outputTokens: 7_600 },
  { workspace: 'portal-mei', daysAgo: 15, hour: 9, model: 'opus', prompt: 'Count typing in a form as activity', file: 'src/session.js',
    answer: 'The smallest change is to refresh lastSeen when a form reports input, at most once a minute. isExpired itself can stay as it is.', costUsd: 1.12, inputTokens: 128_700, outputTokens: 18_900 },
  { workspace: 'portal-priya', daysAgo: 14, hour: 12, model: 'sonnet', prompt: 'Review overdueBills for time zone problems', file: 'src/bills.js',
    answer: 'The function is fine as long as "today" is the customer\'s day. A caller that takes it from the server in UTC would mark bills overdue a few hours early or late.', costUsd: 0.29, inputTokens: 44_800, outputTokens: 7_200 },
  { workspace: 'locator-jonas', daysAgo: 13, hour: 8, model: 'opus', prompt: 'Only show stores that are open now', file: 'src/nearest.js',
    answer: 'Filter before sorting, otherwise a closed store can push an open one out of the three results. The store data has no opening hours yet, so that comes first.', costUsd: 0.93, inputTokens: 104_500, outputTokens: 15_300 },
  { workspace: 'reminders-jonas', daysAgo: 11, hour: 15, model: 'sonnet', prompt: 'Move night reminders to 7:00 instead of dropping them', file: 'src/schedule.js',
    answer: 'For an 8:00 appointment that gives a reminder one hour before, which the clinic should confirm. For the reminder two days before, moving it is harmless.', costUsd: 0.37, inputTokens: 52_000, outputTokens: 9_400 },
  { workspace: 'portal-mei', daysAgo: 8, hour: 10, model: 'sonnet', prompt: 'Write a short test plan for the session change', file: 'src/session.js',
    answer: '1. Idle for 21 minutes: signed out. 2. Typing for 25 minutes: still signed in. 3. Two tabs, one idle: still signed in. 4. Computer asleep for an hour: signed out.', costUsd: 0.21, inputTokens: 33_900, outputTokens: 5_200 },
  { workspace: 'portal-priya', daysAgo: 7, hour: 9, model: 'opus', prompt: 'Which parts of the portal would a dark theme touch?', file: 'README.md',
    answer: 'Nothing in this repository: it holds the rules for bills and sessions, not the pages. The theme belongs in the web front end.', costUsd: 0.24, inputTokens: 31_800, outputTokens: 3_300 },
  { workspace: 'reminders-jonas', daysAgo: 6, hour: 13, model: 'haiku', prompt: 'Summarise what this service does in one sentence', file: 'README.md',
    answer: 'It works out at which moments a patient is reminded of an appointment, and never does so at night.', costUsd: 0.01, inputTokens: 8_700, outputTokens: 600 },
  { workspace: 'locator-jonas', daysAgo: 5, hour: 11, model: 'opus', prompt: 'Add opening hours to the store data and filter on them', file: 'src/nearest.js',
    answer: 'Proposed shape: hours per weekday as [open, close] in the store\'s own time zone. nearestStores then takes the current time and filters before it sorts.', costUsd: 1.38, inputTokens: 151_200, outputTokens: 22_600 },
  { workspace: 'portal-mei', daysAgo: 4, hour: 14, model: 'opus', prompt: 'Two tabs disagree about being signed in. What are the options?', file: 'src/session.js',
    answer: 'Either share lastSeen between tabs through local storage, or let the server keep it. The server is the better place, because it also covers a second device.', costUsd: 0.67, inputTokens: 74_900, outputTokens: 10_700 },
  { workspace: 'checkout-priya', daysAgo: 2, hour: 10, model: 'sonnet', prompt: 'What would we need to accept a second currency?', file: 'src/money.js',
    answer: 'formatCents assumes two decimals. Orders would need a currency, and the number of decimals would have to come from it: yen has none.', costUsd: 0.33, inputTokens: 47_300, outputTokens: 8_100 },
  { workspace: 'locator-visitor', daysAgo: 1, hour: 9, model: 'sonnet', prompt: 'Give me a quick tour of this project', file: 'src/nearest.js',
    answer: 'Two files matter: src/distance.js measures the distance between two points, and src/nearest.js sorts the stores by it and returns the first three.', costUsd: 0.09, inputTokens: 18_400, outputTokens: 1_900 },
];
