import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterJob, isUrgent } from '../src/filter.js';
import { loadConfig, makeJob } from '../src/job.js';

const config = loadConfig();
const fl = (over) => makeJob({
  source: 'freelancer', id: 1, title: 'Angular dashboard fix', description: '',
  budgetType: 'fixed', budgetMaxUsd: 50, bidCount: 3, ...over,
});
// Generic keyword gate (HN; same stackKeywords as boards, no budget or bid rules).
const gen = (over) => makeJob({ source: 'hn', id: 4, title: 'Angular dashboard fix', description: '', ...over });
const board = (source, over) => makeJob({
  source, id: 2, title: 'Angular developer', description: 'Contract role', ...over,
});
const keep = (job) => filterJob(job, config).keep;

test('Freelancer fixed budget floor is $5 (minBudgetUsd; client maximum, converted at the API rate)', () => {
  assert.equal(keep(fl({ budgetMaxUsd: 4.99 })), false);
  assert.equal(keep(fl({ budgetMaxUsd: 7.5 })), true);
  assert.equal(filterJob(fl({ budgetMaxUsd: 29.99 }), { ...config, minBudgetUsd: undefined }).reason, 'budget below floor', 'without minBudgetUsd the bid floor applies');
});

test('hourly floor is $15/h', () => {
  assert.equal(keep(fl({ budgetType: 'hourly', budgetMaxUsd: 14 })), false);
  assert.equal(keep(fl({ budgetType: 'hourly', budgetMaxUsd: 15 })), true);
});

test('a converted INR budget of $132 passes', () => {
  assert.equal(keep(fl({ budgetMaxUsd: 132.73 })), true);
});

test('unknown Freelancer budget is dropped', () => {
  assert.equal(keep(fl({ budgetMaxUsd: null })), false);
});

test('block keywords drop the job', () => {
  const r = filterJob(fl({ title: 'Sales partner, Angular' }), config);
  assert.equal(r.keep, false);
  assert.match(r.reason, /sales/);
});

test('short keywords match whole tokens only', () => {
  assert.equal(keep(fl({ title: 'Java developer' })), false);
  assert.equal(keep(fl({ title: 'Need help in C programming' })), false);
  assert.equal(keep(fl({ title: 'Fix my C# API' })), true);
  assert.equal(keep(fl({ title: 'ASP.NET Core bug' })), true);
  assert.equal(keep(fl({ title: 'Upgrade .NET 8 app' })), true);
  assert.equal(keep(fl({ title: 'Salesforce expert' })), false); // no stack match
});

test('Freelancer jobs with 15 or more bids are dropped, boards are not counted', () => {
  assert.equal(keep(fl({ bidCount: 15 })), false);
  assert.equal(keep(fl({ bidCount: 14 })), true);
  assert.equal(keep(board('remoteok', { bidCount: 60 })), true);
});

test('PDF re-typing and conversion jobs are blocked in the title, on Freelancer only', () => {
  for (const title of ['Re-typing PDF pages into Word', 'Retype scanned document', 'PDF to Excel conversion', 'Copy typing job', 'Typing work from images', 'Convert PDF to Word'])
    assert.equal(keep(fl({ title })), false, title);
  assert.equal(keep(board('remoteok', { title: 'Angular: retype scanned document' })), true);
  assert.equal(keep(makeJob({ source: 'upwork', id: 3, title: 'Angular PDF to Excel conversion', description: '' })), true);
  assert.equal(keep(fl({ title: 'Fix my C# API', description: 'we also use pdf to excel exports' })), true);
});

test('remote boards need an open or Asia location', () => {
  assert.equal(keep(board('remoteok', { location: 'USA only' })), false);
  assert.equal(keep(board('remoteok', { location: 'Worldwide' })), true);
  assert.equal(keep(board('wwr', { location: 'Anywhere in the World' })), true);
  assert.equal(keep(board('himalayas', { location: null })), true);
});

test('full-time board jobs need contract or part-time wording', () => {
  assert.equal(keep(board('himalayas', { employmentType: 'Full Time', description: 'Great team' })), false);
  assert.equal(keep(board('himalayas', { employmentType: 'Full Time', description: 'contract to hire' })), true);
  assert.equal(keep(board('himalayas', { employmentType: 'Contractor', description: '' })), true);
});

test('HN needs only a stack match', () => {
  assert.equal(keep(makeJob({ source: 'hn', id: 3, title: 'SEEKING FREELANCER | LLM agent' })), true);
  assert.equal(keep(makeJob({ source: 'hn', id: 4, title: 'SEEKING FREELANCER | iOS app' })), false);
});

test('urgent sources are Freelancer and HN', () => {
  assert.equal(isUrgent(fl({})), true);
  assert.equal(isUrgent(makeJob({ source: 'hn', id: 1 })), true);
  assert.equal(isUrgent(board('wwr', {})), false);
});

test('block keywords only look at the title and tags', () => {
  assert.equal(keep(fl({ title: 'Angular dashboard', description: 'Show daily sales and email verification from our .NET API' })), true);
  assert.equal(keep(fl({ title: 'Angular dashboard', tags: ['Lead Generation'] })), false);
});

test('sales/commission/youtube/verification block only in the title (đại ca 25/12)', () => {
  assert.equal(keep(fl({ title: 'Angular dashboard', tags: ['Sales'] })), true);
  assert.equal(keep(fl({ title: 'Angular sales rep wanted' })), false);
});

test('shopify and claude code titles skip title blocks (đại ca 25/12)', () => {
  assert.equal(keep(fl({ title: 'BigCommerce to Shopify migration' })), true);
  assert.equal(keep(fl({ title: 'BigCommerce theme fix' })), false);
});

test('a plain "Remote" location counts as open', () => {
  assert.equal(keep(board('remoteok', { location: 'Remote' })), true);
});

test('plural and ChatGPT forms of AI keywords match', () => {
  assert.equal(keep(fl({ title: 'Integrate LLMs into our app' })), true);
  assert.equal(keep(fl({ title: 'ChatGPT integration' })), true);
});

test('Remotive and Jobicy follow the remote-board rules', () => {
  for (const source of ['remotive', 'jobicy']) {
    assert.equal(keep(board(source, { location: 'USA' })), false, `${source}: US-only`);
    assert.equal(keep(board(source, { location: 'Worldwide', employmentType: 'full_time', description: '' })), false, `${source}: full-time`);
    assert.equal(keep(board(source, { location: 'Anywhere', employmentType: 'Contract' })), true, `${source}: open contract`);
    assert.equal(isUrgent(board(source)), false);
  }
});

test('work Claude can do beyond code passes the keyword filter', () => {
  for (const title of ['Translate app from English to Vietnamese', 'Google Sheets automation', 'Clean and merge CSV data', 'Web scraping product prices', 'Write API documentation', 'Scrape tables from websites to CSV']) {
    assert.equal(keep(gen({ title })), true, title);
  }
});

test('academic cheating and Freelancer PDF re-typing stay blocked', () => {
  assert.equal(keep(fl({ title: 'Write my essay on Excel history' })), false);
  assert.equal(keep(fl({ title: 'Data entry from PDF to Excel' })), false); // 'pdf to excel', Freelancer only
});

test('"data entry" in the title is scored, not blocked (đại ca 5/12), Freelancer too (6/12)', () => {
  assert.equal(keep(gen({ title: 'Excel data entry, 150 pages', tags: ['Excel'] })), true);
  assert.equal(keep(fl({ title: 'Excel data entry, 150 pages', tags: ['Excel'] })), true);
});

test('a "Data Entry" tag alone does not block Excel cleanup', () => {
  assert.equal(keep(gen({ title: 'Excel Data Cleanup Expert', tags: ['Excel', 'Data Entry'] })), true);
});

test('long keywords match at a word start: "excellent" is not Excel', () => {
  assert.equal(keep(gen({ title: 'Office assistant', description: 'Excellent communication skills' })), false);
  assert.equal(keep(gen({ title: 'Office assistant', description: 'Build reports in Excel' })), true);
});

test('junk clients are dropped with the reason; unverified payment and a new client with no history are kept', () => {
  const NOW = 1795000000;
  const ok = { paymentVerified: true, depositMade: true, registeredAt: NOW - 400 * 86400, reviews: 5, rating: 4.8, completed: 5 };
  const why = (c) => filterJob(fl({ client: { ...ok, ...c } }), config, NOW).reason;
  assert.equal(why({ paymentVerified: false }), 'client: payment not verified');
  assert.equal(filterJob(fl({ client: { ...ok, reviews: 0, rating: null } }), config, NOW).keep, true, 'verified client without reviews stays');
  assert.equal(filterJob(fl({ client: { ...ok } }), config, NOW).keep, true, 'verified with reviews stays');
  assert.equal(why({ paymentVerified: false, depositMade: false, registeredAt: NOW - 2 * 86400 }), 'client: no deposit, new account');
  assert.equal(why({ depositMade: false, registeredAt: NOW - 2 * 86400 }), 'client: no deposit, new account');
  assert.equal(why({ rating: 3.5, reviews: 4 }), 'client: rated below 4');
  assert.equal(filterJob(fl({ client: { ...ok, depositMade: false } }), config, NOW).keep, true, 'no deposit on an old account stays');
  assert.equal(filterJob(fl({ client: null }), config, NOW).keep, true, 'no client record is kept');
  assert.equal(filterJob(fl({ client: { ...ok, reviews: 0, completed: 0, rating: 0, registeredAt: NOW - 86400 } }), config, NOW).keep, true, 'new verified client without reviews stays (RULES 3.18)');
  assert.equal(keep(fl()), true, 'no record, no drop');
});

test('Vietnamese boards: no keyword gate (Claude scores every job), block words still apply', () => {
  const vn = (source, over) => makeJob({ source, id: 3, title: 'Viết bài chuẩn SEO', description: '', ...over });
  assert.equal(keep(vn('freelancerviet')), true);
  assert.equal(keep(vn('vlance', { title: 'Thiết kế slide thuyết trình' })), true);
  assert.equal(keep(vn('vlance', { title: 'Cần người hỗ trợ xác minh tài khoản công cụ AI Claude' })), false);
  assert.equal(keep(vn('freelancerviet', { title: 'Xác minh tài khoản'.normalize('NFD') })), false);
  assert.equal(keep(board('wwr', { title: 'Viết bài chuẩn SEO', description: 'Contract' })), false);
  assert.equal(isUrgent(vn('freelancerviet')), true);
  assert.equal(isUrgent(vn('vlance')), true);
});

test('QA, website audit and product upload jobs pass the keyword gate', () => {
  for (const title of ['QA tester for our web app', 'Manual testing of checkout flow', 'Website accessibility audit (WCAG 2.1)', 'Improve PageSpeed and Core Web Vitals', 'Find broken links on our site', 'Playwright end-to-end tests', 'Shopify product upload from CSV']) {
    assert.equal(keep(gen({ title })), true, title);
  }
  // whole words only: "qa" does not hit "Qatar"
  assert.equal(keep(gen({ title: 'Logo for a Qatar bakery' })), false);
});

test('code-based web design jobs pass the gate', () => {
  assert.equal(keep(gen({ title: 'Landing page for my SaaS' })), true);
  assert.equal(keep(gen({ title: 'Convert Figma to HTML', description: 'pixel perfect' })), true);
  assert.equal(keep(gen({ title: 'Website redesign', description: 'restyle our portal' })), true);
  assert.equal(keep(gen({ title: 'Fix mobile layout', description: 'responsive design issues with CSS' })), true);
  assert.equal(keep(gen({ title: 'Shopify theme tweaks' })), true);
});

test('no-code builders and pure design jobs are blocked', () => {
  for (const title of ['Framer website', 'Webflow landing page', 'Wix site redesign', 'Squarespace website design',
    'Elementor landing page', 'Logo design for startup', 'Graphic designer for landing page', 'UX designer, Figma redesign']) {
    assert.equal(keep(fl({ title })), false, title);
  }
  assert.equal(keep(fl({ title: 'Logo design for bakery', tags: ['Logo Design', 'Graphic Design'] })), false);
});

test('design words in Freelancer tags do not block a coded web job', () => {
  // Real titles and tags from 26/11 (the last one also gets Illustrator and Logo Design tags).
  const jobs = [
    { title: 'Modernize Web Portal UI/UX', tags: ['PHP', 'JavaScript', 'Website Design', 'Graphic Design', 'CSS', 'HTML', 'UX / User Experience', 'UI / User Interface', 'Figma', 'Web Design'] },
    { title: 'Website UI/UX Redesign for an Existing Dating Platform', tags: ['PHP', 'Website Design', 'Graphic Design', 'User Interface / IA', 'UX / User Experience', 'UI / User Interface', 'Web Development', 'Web Design'] },
    { title: 'Corporate Website Full Modern Redesign', tags: ['Website Design', 'Graphic Design', 'User Interface / IA', 'HTML', 'UX / User Experience', 'UI / User Interface', 'Web Design', 'Illustrator', 'Logo Design'] },
  ];
  for (const j of jobs) assert.deepEqual(filterJob(gen(j), config).keep, true, j.title);
});

test('wider scope keywords keep Node, slides and writing jobs', () => {
  assert.equal(keep(gen({ title: 'Node.js Role-Based Access Control' })), true);
  assert.equal(keep(gen({ title: 'SaaS Proposal Slide Refresh', description: 'Refresh our PowerPoint deck' })), true);
  assert.equal(keep(gen({ title: 'Rewrite my CV', description: 'Tailor my resume' })), true);
  assert.equal(keep(gen({ title: 'Tracking dashboard in Excel' })), true);
});

test('short keywords match whole words only', () => {
  assert.equal(keep(gen({ title: 'Need a nodemailer expert', description: 'jsp pages and cvx files' })), false);
  assert.equal(keep(gen({ title: 'Reactive music app', description: 'node-based audio' })), true); // "node" is a word here
  assert.equal(keep(gen({ title: 'Reactive music app', description: 'jsonnet cvx' })), false);
});

test('web game scope: Three.js/Phaser kept; gambling and engines blocked', () => {
  assert.equal(keep(gen({ title: 'Three.js 3D viewer bug fix' })), true);
  assert.equal(keep(gen({ title: 'Phaser 3 puzzle game', description: 'HTML5 game' })), true);
  assert.equal(keep(gen({ title: 'Browser game prototype in canvas game style' })), true);
  assert.equal(keep(gen({ title: 'Slot machine game in Phaser', description: 'casino' })), false);
  assert.equal(keep(gen({ title: 'Online betting site', description: 'angular' })), false);
  assert.equal(keep(gen({ title: 'Unity game developer', description: 'angular' })), false);
  assert.equal(keep(gen({ title: 'Unreal Engine level', description: 'webgl' })), false);
});

test('INR projects with a budget maximum below minBudgetInr are dropped; others are untouched', () => {
  assert.equal(config.minBudgetInr, 1500);
  const inr = (max, code = 'INR') => fl({ currency: { code, sign: code, usdRate: 0.012, min: 100, max } });
  assert.equal(filterJob(inr(1499), config).keep, false, 'below');
  assert.match(filterJob(inr(1499), config).reason, /INR/);
  assert.equal(filterJob(inr(1500), config).reason?.includes('INR'), false, 'equal is not dropped by the INR floor');
  assert.equal(filterJob(inr(5000), config).reason?.includes('INR'), false, 'above');
  assert.equal(filterJob(inr(100, 'EUR'), config).reason?.includes('INR'), false, 'other currency unaffected');
  assert.equal(filterJob(fl({ currency: null }), config).reason?.includes('INR'), false, 'USD unaffected');
});

test('the INR floor is for fixed-price projects only; hourly INR goes by the hourly USD floor', () => {
  const inr = (max, over) => fl({ currency: { code: 'INR', sign: '₹', usdRate: 0.012, min: 100, max }, ...over });
  const h = (max, usd) => inr(max, { budgetType: 'hourly', budgetMaxUsd: usd });
  const r = filterJob(h(1400, 16.8), config);
  assert.equal(r.keep, true, 'hourly INR 1400/h passes the INR floor and the hourly USD floor');
  const low = filterJob(h(1000, 12), config);
  assert.equal(low.keep, false);
  assert.equal(low.reason, 'hourly below floor', 'dropped by the hourly rule, not the INR rule');
  assert.equal(filterJob(h(100, 1.2), config).reason, 'hourly below floor');
  assert.equal(filterJob(inr(1499, { budgetMaxUsd: 18 }), config).reason, 'INR budget below floor');
  assert.equal(filterJob(inr(1500, { budgetMaxUsd: 4 }), config).reason, 'budget below floor', 'fixed INR 1500 passes the INR floor, not the USD floor');
  assert.equal(filterJob(inr(3000, { budgetMaxUsd: 36 }), config).keep, true, 'fixed INR 3000 kept');
  assert.equal(filterJob(fl({ currency: null, budgetMaxUsd: 30 }), config).keep, true, 'USD unaffected');
});

test('out-of-scope blockKeywords drop BI, academic, ads/sales, AI-rater, 18+, no-code/ERP/CAD/embedded, and VN junk', () => {
  for (const title of [
    'Power BI dashboard for finance',
    'Tableau report developer',
    'Looker Studio dashboard',
    'Master thesis in Python',
    'Facebook ads manager',
    'Cold email outreach specialist',
    'AI trainer for LLM',
    'uTest mobile app tester',
    'NSFW content moderator',
    'Bubble.io SaaS MVP',
    'Odoo ERP customization',
    'SolidWorks 3D model',
    'ESP32 firmware in C++',
  ]) {
    assert.equal(keep(fl({ title })), false, title);
  }
  const vn = (title) => makeJob({ source: 'freelancerviet', id: 9, title, description: '' });
  for (const title of [
    'Thiết kế nội thất căn hộ',
    'Tuyển kế toán tổng hợp',
    'Dựng video TikTok',
    'Chạy quảng cáo Facebook',
    'Môi giới bất động sản',
    'Thiết kế kiến trúc nhà phố',
    'Render 3dmax nội thất',
  ]) {
    assert.equal(keep(vn(title)), false, title);
  }
});

test('titleBlockKeywords drop mobile apps and non-dev support without blocking bare iOS/Android web work', () => {
  for (const title of [
    'Build an iOS app in React',
    'Android app bug fix',
    'React Native developer needed',
    'Flutter checkout screen',
    'Swift developer for API',
    'Kotlin mobile app',
    'Mobile application UI',
    'Sign APK and IPA release',
    'Virtual assistant for admin',
    'Chat support agent',
    'Call center representative',
    'Social media manager',
  ]) {
    assert.equal(keep(gen({ title })), false, title);
  }
  assert.equal(keep(gen({ title: 'Fix CSS bug on iOS Safari' })), true);
  assert.equal(keep(gen({ title: 'Fix responsive CSS on Android Chrome' })), true);
});

test('tightened stackKeywords drop bare qa/blog/article while keeping specific phrases', () => {
  assert.equal(keep(gen({ title: 'Customer support Q&A', description: 'Answer QA tickets' })), false);
  assert.equal(keep(gen({ title: 'Travel blog', description: 'Write a blog' })), false);
  assert.equal(keep(gen({ title: 'Write an article', description: 'General article' })), false);

  for (const title of [
    'QA testing for web app',
    'Quality assurance engineer',
    'Manual testing of checkout',
    'Blog writing for SaaS',
    'Technical blog post',
    'Article writing on APIs',
    'Technical article writer',
  ]) {
    assert.equal(keep(gen({ title })), true, title);
  }
});

test('age filter drops stale Freelancer (>7d) and board (>21d) jobs when postedAt > 0', () => {
  const NOW = 1795000000;
  assert.equal(config.maxAgeDaysFreelancer, 7);
  assert.equal(config.maxAgeDaysBoard, 21);

  assert.equal(filterJob(fl({ postedAt: NOW - 8 * 86400 }), config, NOW).reason, 'too old');
  assert.equal(filterJob(fl({ postedAt: NOW - 7 * 86400 }), config, NOW).keep, true);
  assert.equal(filterJob(fl({ postedAt: 0 }), config, NOW).keep, true);

  assert.equal(filterJob(board('remoteok', { postedAt: NOW - 22 * 86400 }), config, NOW).reason, 'too old');
  assert.equal(filterJob(board('remoteok', { postedAt: NOW - 21 * 86400 }), config, NOW).keep, true);
  assert.equal(filterJob(board('remoteok', { postedAt: 0 }), config, NOW).keep, true);
});

test('review fixes: platform/ads words block only in the title, narrow VN phrases, blog/QA phrases pass', () => {
  for (const tags of [['Shopify', 'Magento'], ['Shopify', 'BigCommerce'], ['Website Design', 'Google Ads', 'PPC'], ['Shopify', 'Salesforce']]) {
    assert.equal(keep(gen({ title: 'Shopify store fixes', tags })), true, tags.join(','));
  }
  assert.equal(keep(gen({ title: 'Magento 2 store migration' })), false);
  assert.equal(keep(gen({ title: 'Google Ads campaign setup' })), false);
  const vn = (title) => makeJob({ source: 'freelancerviet', id: 9, title, description: '' });
  for (const title of ['Làm website bất động sản', 'Tư vấn kiến trúc phần mềm Node.js', 'Làm file Excel kế toán']) {
    assert.equal(keep(vn(title)), true, title);
  }
  assert.equal(keep(gen({ title: 'Excel bubble chart dashboard' })), true);
  assert.equal(keep(gen({ title: 'Python outlier detection script' })), true);
  for (const title of ['Blog writer for SaaS', 'Write blogs for our store', 'QA engineer for web app', 'QA automation with Playwright']) {
    assert.equal(keep(gen({ title, description: '' })), true, title);
  }
});

test('titleBlockExceptions let Android/mobile app testing titles through', () => {
  assert.equal(keep(fl({ title: 'Android app testing on real device', description: 'manual testing, bug report' })), true);
  assert.equal(keep(fl({ title: 'Mobile app QA tester', description: 'qa testing' })), true);
  assert.equal(keep(fl({ title: 'Android app bug fix' })), false);
});

test('Freelancer gate: only the proven stack, read from the title and skill tags', () => {
  for (const [title, tags] of [
    ['Shopify theme section fix', []],
    ['Fix bug in our web API', ['.NET', 'C# Programming']],
    ['ASP.NET Core MVC page', []],
    ['Angular dashboard fix', []],
    ['AI Chatbot Integration Needed', []],
    ['Build an AI agent for support emails', []],
    ['Comprehensive Manual Website Testing - No Development', []],
    ['Small Business Web App QA', []],
    ['Figma to HTML landing page', []],
    ['Dockerize our API for Cloud Run', []],
    ['Set Up n8n Cloud Automation', []], // Upwork keywords added 17/12 (đại ca)
    ['Website fix: broken checkout button', []],
    ['WooCommerce Gift Booking Cart Setup', ['WordPress', 'WooCommerce']], // WordPress/Python added 17/12 (đại ca)
    ['Fix WordPress PHP 8.3 Blank Page', []],
    ['Python data analysis notebook', ['Python']],
  ]) assert.equal(keep(fl({ title, tags })), true, title);
  // A scraping job now passes the stack gate but a lead-list title is still blocked.
  assert.equal(keep(fl({ title: 'Python Scraper: Business Contacts', tags: ['Python', 'Web Scraping'] })), false);
  for (const [title, tags] of [
    ['Logo animation for intro', ['After Effects']],
    ['Translate website into Spanish', ['Translation']],
    ['Rewrite my CV', ['Resume Writing']],
    ['Node.js Role-Based Access Control', ['Node.js']],
    ['Build a dashboard', ['React.js']],
  ]) assert.equal(filterJob(fl({ title, tags }), config).reason, 'not in Freelancer stack', title);
  // A stack word only in the description does not count on Freelancer; it does elsewhere.
  assert.equal(keep(fl({ title: 'Office helper', description: 'we use Shopify and ChatGPT' })), false);
  assert.equal(keep(gen({ title: 'Office helper', description: 'we use Shopify and ChatGPT' })), true);
});

test('Freelancer title blocks: PDF conversion/re-typing, accounting, lead lists; a core stack word cancels them', () => {
  for (const title of ['Copy Company Info from PDFs', 'Recreate PDF Tables in Excel',
    'Multi-Period Ledger Reconciliation Cleanup', 'Audit Accounting Spreadsheet Formulas', 'Build a lead list of retailers'])
    assert.equal(keep(fl({ title, tags: ['Shopify'] })), false, title); // tag passes the stack gate; the title still blocks
  // Reopened 6/12 (đại ca "mở lại data excel transcription"): data entry, Excel/VBA, spreadsheets, CSV, transcription.
  for (const title of ['Excel VBA Dual-View Dashboard', 'Extract Invoice Data to Spreadsheet', 'Audio transcription, English podcast',
    'Data entry for our CRM', 'Clean and merge CSV files', 'Google Sheets formulas', 'Translate app strings into Vietnamese'])
    assert.equal(keep(fl({ title })), true, title);
  assert.equal(keep(fl({ title: 'Shopify product import from Excel' })), true);
  assert.equal(keep(fl({ title: 'C# Excel add-in bug fix' })), true);
  assert.equal(keep(fl({ title: 'Retype PDF pages', tags: ['Shopify'] })), false);
  assert.equal(keep(gen({ title: 'Excel VBA Dual-View Dashboard' })), true, 'other sources unchanged');
});

test('Freelancer non-biddable jobs (pf_only, qualified, hireme) are dropped; NDA/sealed/featured/missing upgrades pass', () => {
  assert.deepEqual(filterJob(fl({ upgrades: { pfOnly: true } }), config), { keep: false, reason: 'not biddable: preferred only' });
  assert.deepEqual(filterJob(fl({ upgrades: { qualified: true } }), config), { keep: false, reason: 'not biddable: exam required' });
  assert.deepEqual(filterJob(fl({ upgrades: { hireme: true } }), config), { keep: false, reason: 'not biddable: hireme' });
  assert.equal(keep(fl({ upgrades: { nda: true, sealed: true, featured: true, nonpublic: true, recruiter: true } })), true);
  assert.equal(keep(fl({ upgrades: null })), true);
  assert.equal(keep(fl({})), true);
});

test('a RAG title passes the keyword gate (đại ca 25/12)', () => {
  assert.equal(keep(board('remoteok', { title: 'Build a RAG pipeline over our docs', location: 'Remote' })), true);
});

test('Working Nomads, QAAnywhere and Freelancermap follow remote-board rules (location, full-time, age, not urgent)', () => {
  const NOW = 1795000000;
  for (const source of ['workingnomads', 'qaanywhere', 'freelancermap']) {
    assert.equal(keep(board(source, { location: 'USA only' })), false, `${source}: US-only dropped`);
    assert.equal(keep(board(source, { location: 'Worldwide', employmentType: 'Full-time', description: 'Great team' })), false, `${source}: full-time dropped`);
    assert.equal(filterJob(board(source, { location: 'Worldwide', postedAt: NOW - 22 * 86400 }), config, NOW).reason, 'too old', `${source}: >21d dropped`);
    assert.equal(keep(board(source, { location: 'Worldwide', employmentType: 'Part-time' })), true, `${source}: open part-time kept`);
    assert.equal(isUrgent(board(source)), false, `${source}: not urgent`);
  }
});

test('FLEXIBLE catches hourly, fractional, retainer, independent contractor and 10-25h/week without matching full-time 40 hours', () => {
  for (const phrase of [
    'Hourly engagement',
    'Fractional QA lead',
    'Monthly retainer available',
    'Independent contractor role',
    '10-20 hours per week',
    '15-20 hours',
    '20 hours/week',
  ]) {
    assert.equal(keep(board('himalayas', { employmentType: 'Full-time', description: `Angular role, ${phrase}` })), true, phrase);
  }
  for (const ft of [
    'full-time 40 hours',
    '40 hours/week',
    '35-40 hours per week',
    '20 hours of experience with Angular',
  ]) {
    assert.equal(keep(board('himalayas', { employmentType: 'Full-time', description: `Angular role, ${ft}` })), false, ft);
  }
});

test('allowedLocations keeps global/international/southeast asia/utc+7 and does not false-match Seattle or Research', () => {
  for (const loc of ['Global', 'International', 'Southeast Asia', 'UTC+7']) {
    assert.equal(keep(board('remoteok', { location: loc })), true, loc);
  }
  for (const loc of ['Seattle, WA', 'Research Triangle, US', 'USA only']) {
    assert.equal(keep(board('remoteok', { location: loc })), false, loc);
  }
});

test('Freelancer jobs in Vietnamese: new or unverified clients stay, hourly floor 8; bad ratings still drop', () => {
  const NOW = 1_800_000_000;
  const risky = { paymentVerified: false, depositMade: false, registeredAt: NOW - 2 * 86400, reviews: 0, rating: null };
  const vi = (over) => fl({ title: 'English to Vietnamese Contract Translation', postedAt: NOW, ...over });
  const why = (j) => filterJob(j, config, NOW).reason;
  assert.equal(filterJob(vi({ client: risky }), config, NOW).keep, true);
  assert.equal(filterJob(fl({ title: 'Contract translation', tags: ['Vietnamese Translator'], client: risky }), config, NOW).keep, true, 'tag is enough');
  assert.equal(why(vi({ client: { ...risky, reviews: 3, rating: 3.2 } })), 'client: rated below 4');
  assert.equal(why(fl({ client: risky })), 'client: no deposit, new account', 'other jobs unchanged');
  const h = (budgetMaxUsd, over) => ({ budgetType: 'hourly', budgetMinUsd: 2, budgetMaxUsd, ...over });
  assert.equal(filterJob(vi(h(8)), config, NOW).keep, true);
  assert.equal(why(vi(h(7.9))), 'hourly below floor');
  assert.equal(why(fl(h(14))), 'hourly below floor');
});

test('Freelancer: plain HTML, CSS, JavaScript and Zendesk jobs pass the stack gate; React, Node.js and Laravel alone do not', () => {
  for (const [title, tag] of [['Fix page layout', 'HTML'], ['Style tweaks', 'CSS'], ['Bug in form', 'JavaScript'], ['Zendesk integration setup', 'Zendesk']]) {
    assert.equal(filterJob(fl({ title, tags: [tag] }), config).keep, true, title);
  }
  for (const tag of ['React.js', 'Node.js', 'Laravel']) {
    assert.equal(filterJob(fl({ title: 'Backend work', tags: [tag] }), config).reason, 'not in Freelancer stack', tag);
  }
});

test('product clips: the title cancels only the video-editing block words', () => {
  const live = config;
  const mk = (title, tags = ['Video Editing', 'Motion Graphics'], description = 'Short clip.') =>
    ({ source: 'upwork', title, description, tags, budgetType: 'fixed', budgetMaxUsd: 300 });
  for (const t of ['Video Editor / Motion Designer for SaaS Product Demo', 'Short promo video for our Shopify store', 'App demo videos needed']) {
    assert.equal(filterJob(mk(t), live).keep, true, t);
  }
  assert.match(filterJob(mk('Photo & Video Editor for film footage'), live).reason, /video editing/);
  assert.equal(filterJob(mk('Product demo video', ['3D Modeling']), live).keep, false);
});
