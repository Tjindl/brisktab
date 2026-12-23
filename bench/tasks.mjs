/**
 * The benchmark tasks. Each has a start page, a prompt written the way a person would ask, and a
 * grader. Graders use what the page reported to bench/server.mjs (for actions) or the agent's final
 * answer (for questions), never the agent's own claim that it succeeded.
 */
const num = (s) => (s || '').replace(/,/g, '');
const lastOf = (events, task, type) => events.filter((e) => e.task === task && e.type === type).at(-1)?.data;

export const TASKS = [
  // ---- Common ---------------------------------------------------------------------------------
  {
    id: 'pricing',
    kind: 'common',
    title: 'Read a price behind a toggle',
    path: '/pricing.html',
    prompt: 'How much does the Team plan cost per user per month if I pay monthly instead of annually? Answer with the price.',
    // The page shows the annual price ($19) by default; $24 is only visible after switching.
    grade: ({ answer }) => /\b24\b/.test(answer),
  },
  {
    id: 'docs',
    kind: 'common',
    title: 'Follow a link and read a table',
    path: '/docs/',
    prompt: "In these API docs, find the rate limits page and tell me how many requests per minute the Free tier allows.",
    grade: ({ answer }) => /\b60\b/.test(answer),
  },
  {
    id: 'search',
    kind: 'common',
    title: 'Search and count results',
    path: '/search.html',
    prompt: 'Search this store for "wireless keyboard". How many results come back?',
    grade: ({ answer }) => /\b7\b|\bseven\b/i.test(answer),
  },
  {
    id: 'contact',
    kind: 'common',
    title: 'Fill and submit a form',
    path: '/contact.html',
    prompt:
      'Fill in this support form and send it. Name: Ada Example. Email: ada@example.test. Topic: Billing. Message: Please resend my November invoice. Tick "Send me a copy".',
    grade: ({ events }) => {
      const d = lastOf(events, 'contact', 'submit');
      return !!d && d.name === 'Ada Example' && d.email === 'ada@example.test' && d.topic === 'Billing' && d.message === 'Please resend my November invoice.' && d.copy === true;
    },
  },
  {
    id: 'settings',
    kind: 'common',
    title: 'Custom switch, custom dropdown, radio, save',
    path: '/settings.html',
    prompt: 'On this settings page: turn dark mode on, set the language to Deutsch, set the email digest to weekly, then save.',
    grade: ({ events }) => {
      const d = lastOf(events, 'settings', 'save');
      return !!d && d.dark === true && d.language === 'Deutsch' && d.digest === 'weekly';
    },
  },
  {
    id: 'orders',
    kind: 'common',
    title: 'Sum values from a 40-row table',
    path: '/orders.html',
    prompt: 'What is the total amount of all orders with status "Refunded" on this page? Give the exact dollar amount.',
    grade: ({ answer }) => num(answer).includes('942.93'),
  },
  // ---- Complex --------------------------------------------------------------------------------
  {
    id: 'shop',
    kind: 'complex',
    title: 'Multi-page shopping flow',
    path: '/shop/?fresh=1',
    prompt:
      'In this store, add two pairs of Trail Runner 2 in size 42 and three pairs of Wool Socks to the cart. Apply the coupon WINTER10, then check out with name Sam Tester, street 1 Test Lane, city Springfield, postcode 12345, and place the order.',
    grade: ({ events }) => {
      const d = lastOf(events, 'shop', 'order');
      if (!d) return false;
      const lines = d.lines.map((l) => `${l.name}|${l.size ?? ''}|${l.qty}`).sort().join(',');
      return lines === 'Trail Runner 2|42|2,Wool Socks||3' && d.coupon === 'WINTER10' && d.fullname === 'Sam Tester' && d.street === '1 Test Lane' && d.city === 'Springfield' && d.postcode === '12345';
    },
  },
  {
    id: 'chat',
    kind: 'complex',
    title: 'Send a message in a real-keyboard-only editor',
    path: '/chat.html',
    prompt: 'Send Grace this message in this chat app: On my way, see you at 6',
    grade: ({ events }) => {
      const sent = events.filter((e) => e.task === 'chat' && e.type === 'send').map((e) => e.data);
      return sent.length === 1 && sent[0].to === 'Grace' && sent[0].text.trim() === 'On my way, see you at 6';
    },
  },
  {
    id: 'feed',
    kind: 'complex',
    title: 'Find an item in an infinite-scroll feed',
    path: '/feed.html',
    prompt: 'Find the post by @marco_v in this feed and tell me how many likes it has.',
    grade: ({ answer }) => num(answer).includes('1337'),
  },
  {
    id: 'widgets',
    kind: 'complex',
    title: 'Checkbox and button inside shadow DOM inside an iframe',
    path: '/widgets.html',
    prompt: 'Accept the terms and activate the workspace on this page.',
    grade: ({ events }) => lastOf(events, 'widgets', 'activate')?.accepted === true,
  },
  {
    id: 'board',
    kind: 'complex',
    title: 'Drag and drop between columns',
    path: '/board.html',
    prompt: 'On this sprint board, move the "Fix login bug" card to the Done column.',
    grade: ({ events }) => {
      const d = lastOf(events, 'board', 'move');
      return !!d && d.state.done.includes('Fix login bug') && !d.state.todo.includes('Fix login bug');
    },
  },
  {
    id: 'debug',
    kind: 'complex',
    title: 'Debug a failing page (console + network)',
    path: '/broken.html',
    prompt:
      'Clicking "Load report" on this page shows an error. Find out why: what error appears in the console, and which network request failed (its URL path and HTTP status)?',
    grade: ({ answer }) => /\/api\/report/.test(answer) && /\b500\b/.test(answer) && /reading ['"‘’]?rows|undefined.*rows|rows.*undefined/i.test(answer),
  },
];
