import test from 'node:test';
import assert from 'node:assert/strict';
import { isCloudModel, orderOcrModels, orderTextModels, setDeepseekKeyLoader } from '../src/core/ai-models.js';

// ห้ามต่อฐาน: เทสต์ชุดเดิมไม่มีกุญแจ DeepSeek
setDeepseekKeyLoader(async () => null);

// รายชื่อโมเดลบนเซิร์ฟเวอร์จริง ณ 30 ต.ค. 2569
const SERVER_NOW = ['deepseek-v4.1-flash:cloud', 'muse-spark-open:cloud', 'beam:cloud', 'glm-5.3:cloud'];

test('รู้ว่าโมเดลไหนเป็น cloud', () => {
  assert.equal(isCloudModel('glm-5.3:cloud'), true);
  assert.equal(isCloudModel('qwen3.5:9b'), false);
  assert.equal(isCloudModel('scb10x/typhoon-ocr1.5-3b:latest'), false);
});

test('แปลงเนื้องาน: โมเดลที่ตั้งไว้หายไป → ใช้ cloud ที่มีอยู่จริง', () => {
  const order = orderTextModels(SERVER_NOW, ['qwen3.5:9b']);
  assert.deepEqual(order, SERVER_NOW);
});

test('แปลงเนื้องาน: ที่ตั้งไว้ก่อน แล้วในบริษัท แล้ว cloud · ไม่เอาโมเดล OCR/embedding', () => {
  const available = ['glm-5.3:cloud', 'llama3:8b', 'scb10x/typhoon-ocr1.5-3b:latest', 'nomic-embed-text', 'qwen3.5:9b'];
  assert.deepEqual(orderTextModels(available, ['qwen3.5:9b']), ['qwen3.5:9b', 'llama3:8b', 'glm-5.3:cloud']);
});

test('OCR: ห้ามใช้ cloud — เซิร์ฟเวอร์ตอนนี้ไม่มีโมเดลให้ใช้', () => {
  assert.deepEqual(orderOcrModels(SERVER_NOW, ['scb10x/typhoon-ocr1.5-3b:latest']), []);
  assert.deepEqual(orderOcrModels(['ocr-model:cloud'], []), []);
});

test('OCR: ที่ตั้งไว้ก่อน แล้วโมเดลในบริษัทที่ชื่อมี ocr', () => {
  const available = ['glm-5.3:cloud', 'other-ocr:2b', 'scb10x/typhoon-ocr1.5-3b:latest', 'llama3:8b'];
  assert.deepEqual(orderOcrModels(available, ['scb10x/typhoon-ocr1.5-3b:latest']), ['scb10x/typhoon-ocr1.5-3b:latest', 'other-ocr:2b']);
});

test('แปลงเนื้องาน: โมเดลที่ตอบ 402 ข้ามไปตัวถัดไปโดยไม่นับรอบ จนเจอตัวที่ใช้ได้', async () => {
  const { withTextModel } = await import('../src/core/ai-models.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ models: SERVER_NOW.map((name) => ({ name })) }) });
  process.env.OLLAMA_HOST = 'http://ai.test';
  try {
    const tried = [];
    const out = await withTextModel(async (model) => {
      tried.push(model);
      if (model !== 'beam:cloud') throw new Error('ollama HTTP 402');
      return model;
    });
    assert.equal(out, 'beam:cloud');
    assert.deepEqual(tried, ['deepseek-v4.1-flash:cloud', 'muse-spark-open:cloud', 'beam:cloud']);
    // รอบถัดไปไม่ลองตัวที่ตอบ 402 แล้ว
    const again = [];
    await withTextModel(async (model) => { again.push(model); return model; });
    assert.deepEqual(again, ['beam:cloud']);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OLLAMA_HOST;
  }
});

test('แปลงเนื้องาน: ล้มแบบช้า/ตอบผิดรูป ลองไม่เกิน 3 ตัว', async () => {
  const { orderTextModels } = await import('../src/core/ai-models.js');
  const { withTextModel } = await import('../src/core/ai-models.js?slow');
  const realFetch = globalThis.fetch;
  const five = ['a:cloud', 'b:cloud', 'c:cloud', 'd:cloud', 'e:cloud'];
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ models: five.map((name) => ({ name })) }) });
  process.env.OLLAMA_HOST = 'http://ai2.test';
  try {
    const tried = [];
    await assert.rejects(withTextModel(async (model) => { tried.push(model); throw new Error('ollama ตอบไม่ใช่ JSON'); }));
    assert.deepEqual(tried, orderTextModels(five, []).slice(0, 3));
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OLLAMA_HOST;
  }
});

// ---- DeepSeek สำรองเมื่อเครื่องบริษัทค้าง (เจ้าของสั่ง 9 ธ.ค. 2569 · วันนั้นเซิร์ฟเวอร์ AI ไม่ตอบเกิน 3 นาที) ----
// กุญแจปลอม ห้ามใช้กุญแจจริง · ห้ามต่อฐาน (ใส่ตัวอ่านกุญแจเอง)
const FAKE_KEY = 'sk-test-0000000000000000';

function timeoutError() {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
}

/** เซิร์ฟเวอร์ปลอม: รายชื่อโมเดลบริษัท · คำสั้นของเครื่องบริษัท (ตอบ/ค้าง) · รายชื่อโมเดล DeepSeek */
// รายชื่อแบบ OpenRouter (ทุกค่ายปนกัน)
const ROUTER_IDS = ['openai/gpt-5-mini', 'deepseek/deepseek-r1', 'deepseek/deepseek-chat:free', 'deepseek/deepseek-chat:batch', 'deepseek/deepseek-v4-pro:tee', 'deepseek/deepseek-chat', 'deepseek/deepseek-r1-distill-llama-70b'];

function fakeFetch({ local = ['qwen3.5:9b'], localChat = 'ok', deepseekIds = ['deepseek-chat', 'deepseek-reasoner'], routerIds = ROUTER_IDS, routerKeyOk = true, calls = [] } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: local.map((name) => ({ name })) }) };
    if (u.endsWith('/api/chat')) {
      if (localChat === 'timeout') throw timeoutError();
      return { ok: true, json: async () => ({ message: { content: '{}' }, done_reason: 'stop' }) };
    }
    if (u === 'https://api.deepseek.com/models') return { ok: true, json: async () => ({ data: deepseekIds.map((id) => ({ id })) }) };
    if (u === 'https://api.deepseek.com/chat/completions' || u === 'https://openrouter.ai/api/v1/chat/completions') {
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) };
    }
    if (u === 'https://openrouter.ai/api/v1/key') return { ok: routerKeyOk, status: routerKeyOk ? 200 : 401, json: async () => ({}) };
    if (u === 'https://openrouter.ai/api/v1/models') return { ok: true, json: async () => ({ data: routerIds.map((id) => ({ id })) }) };
    throw new Error(`unexpected ${u}`);
  };
}

async function withFake(tag, opts, fn) {
  const mod = await import(`../src/core/ai-models.js?${tag}`);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(opts);
  process.env.OLLAMA_HOST = `http://${tag}.test`;
  mod.setDeepseekKeyLoader(async () => (opts.key === undefined ? FAKE_KEY : opts.key), async () => opts.choice ?? null);
  try {
    await fn(mod);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OLLAMA_HOST;
  }
}

test('DeepSeek: เลือกตัวที่ตั้งไว้ → deepseek-chat → ตัวที่ไม่ใช่ reasoner', async () => {
  const { pickDeepseekModel } = await import('../src/core/ai-models.js');
  assert.equal(pickDeepseekModel(['deepseek-chat', 'deepseek-v5'], 'deepseek-v5'), 'deepseek-v5');
  assert.equal(pickDeepseekModel(['deepseek-reasoner', 'deepseek-chat'], 'ไม่มีตัวนี้'), 'deepseek-chat');
  assert.equal(pickDeepseekModel(['deepseek-reasoner', 'deepseek-v5-flash']), 'deepseek-v5-flash');
  assert.equal(pickDeepseekModel([]), null);
});

test('เครื่องบริษัทไม่ตอบใน 30 วิ → ใช้ DeepSeek เลย ไม่รอเครื่องบริษัท', async () => {
  await withFake('ds-down', { localChat: 'timeout' }, async ({ withTextModel }) => {
    const tried = [];
    const out = await withTextModel(async (model) => { tried.push(model); return model; });
    assert.equal(out, 'deepseek:deepseek-chat');
    assert.deepEqual(tried, ['deepseek:deepseek-chat']);
  });
});

test('เครื่องบริษัทตอบได้ → ใช้เครื่องบริษัท ไม่เสียเงิน DeepSeek', async () => {
  await withFake('ds-up', {}, async ({ withTextModel }) => {
    const tried = [];
    await withTextModel(async (model) => { tried.push(model); return model; });
    assert.deepEqual(tried, ['qwen3.5:9b']);
  });
});

test('เครื่องบริษัทตอบคำสั้นได้แต่ค้างตอนทำงานจริง → ข้ามโมเดลบริษัทตัวที่เหลือ ไป DeepSeek · รอบถัดไป DeepSeek ก่อน', async () => {
  await withFake('ds-stuck', { local: ['qwen3.5:9b', 'llama3:8b'] }, async ({ withTextModel }) => {
    const tried = [];
    const out = await withTextModel(async (model) => {
      tried.push(model);
      if (!model.startsWith('deepseek:')) throw timeoutError();
      return model;
    });
    assert.equal(out, 'deepseek:deepseek-chat');
    assert.deepEqual(tried, ['qwen3.5:9b', 'deepseek:deepseek-chat']);
    const again = [];
    await withTextModel(async (model) => { again.push(model); return model; });
    assert.deepEqual(again, ['deepseek:deepseek-chat']);
  });
});

test('ยังไม่วางกุญแจ → เหมือนเดิม ไม่ลองคำสั้น ไม่เรียก DeepSeek', async () => {
  const calls = [];
  await withFake('ds-nokey', { key: null, calls }, async ({ withTextModel }) => {
    const tried = [];
    await withTextModel(async (model) => { tried.push(model); return model; });
    assert.deepEqual(tried, ['qwen3.5:9b']);
  });
  assert.equal(calls.some((c) => c.url.includes('deepseek') || c.url.endsWith('/api/chat')), false);
});

test('อ่านเรซูเม่ (localOnly): ไม่ส่ง cloud ของ Ollama แต่ส่ง DeepSeek ได้', async () => {
  await withFake('ds-resume', { local: ['glm-5.3:cloud', 'qwen3.5:9b'], localChat: 'timeout' }, async ({ withTextModel }) => {
    const tried = [];
    await assert.rejects(withTextModel(async (model) => { tried.push(model); throw new Error('ตอบผิดรูป'); }, { localOnly: true }));
    assert.deepEqual(tried, ['deepseek:deepseek-chat']);
  });
});

test('DeepSeek ตอบ 402 (เงินหมด) → ข้าม 30 นาที กลับไปใช้เครื่องบริษัท', async () => {
  await withFake('ds-402', { localChat: 'timeout' }, async ({ withTextModel }) => {
    const tried = [];
    await assert.rejects(withTextModel(async (model) => {
      tried.push(model);
      if (model.startsWith('deepseek:')) throw new Error('deepseek HTTP 402');
      return model;
    }));
    assert.deepEqual(tried, ['deepseek:deepseek-chat']);
    const again = [];
    await withTextModel(async (model) => { again.push(model); return model; });
    assert.deepEqual(again, ['qwen3.5:9b']);
  });
});

test('chatJson ส่งหา DeepSeek: กุญแจในหัว · บังคับ JSON · ชื่อโมเดลไม่มีคำนำหน้า · โครงสร้างอยู่ในคำสั่ง', async () => {
  const calls = [];
  await withFake('ds-chat', { calls }, async ({ chatJson }) => {
    const schema = { type: 'object', properties: { title: { type: 'string' } } };
    const out = await chatJson({ model: 'deepseek:deepseek-chat', system: 'คุณคือผู้ช่วย', user: 'สวัสดี', schema, options: { temperature: 0.4, num_predict: 2048, num_ctx: 16384 } });
    assert.deepEqual(out, { content: '{"ok":true}', doneReason: 'stop' });
    const req = calls.find((c) => c.url.endsWith('/chat/completions'));
    assert.equal(req.init.headers.Authorization, `Bearer ${FAKE_KEY}`);
    const body = JSON.parse(req.init.body);
    assert.equal(body.model, 'deepseek-chat');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.max_tokens, 2048);
    assert.equal(body.temperature, 0.4);
    assert.equal('num_ctx' in body, false);
    assert.equal('reasoning' in body, false); // DeepSeek ตรงไม่รู้จักช่องนี้
    assert.match(body.messages[0].content, /"title"/);
    assert.equal(body.messages[1].content, 'สวัสดี');
  });
});

test('สถานะบนหน้าเว็บ: เครื่องบริษัทค้าง + มีกุญแจ = แปลงเนื้องานใช้ DeepSeek', async () => {
  await withFake('ds-status', { localChat: 'timeout' }, async ({ aiStatus }) => {
    const s = await aiStatus();
    assert.equal(s.text_model, 'deepseek:deepseek-chat');
    assert.equal(s.local_ok, false);
    assert.equal(s.deepseek, 'ok');
  });
  await withFake('ds-status-nokey', { key: null }, async ({ aiStatus }) => {
    const s = await aiStatus();
    assert.equal(s.text_model, 'qwen3.5:9b');
    assert.equal(s.deepseek, 'no_key');
  });
});

// ---- กุญแจ OpenRouter (เจ้าของมีกุญแจ OpenRouter 9 ธ.ค. 2569 · รอบแรกส่งไป DeepSeek ตรงได้ "ไม่รับกุญแจนี้") ----
const ROUTER_KEY = 'sk-or-v1-test-000000000000';

test('OpenRouter: เลือกเฉพาะ deepseek/… ไม่เอาตัวฟรี ตัวคิดนาน หรือตัวย่อส่วน', async () => {
  const { pickDeepseekModel } = await import('../src/core/ai-models.js');
  assert.equal(pickDeepseekModel(ROUTER_IDS), 'deepseek/deepseek-chat');
  assert.equal(pickDeepseekModel(['deepseek/deepseek-r1', 'deepseek/deepseek-v4', 'openai/gpt-5']), 'deepseek/deepseek-v4');
  assert.equal(pickDeepseekModel(['openai/gpt-5', 'deepseek/deepseek-chat:free']), null);
});

test('กุญแจ OpenRouter: ลองกุญแจที่ /key แล้วเรียก DeepSeek ผ่าน OpenRouter', async () => {
  const calls = [];
  await withFake('or-ok', { key: ROUTER_KEY, localChat: 'timeout', calls }, async ({ withTextModel, chatJson }) => {
    const model = await withTextModel(async (m) => m);
    assert.equal(model, 'deepseek:deepseek/deepseek-chat');
    await chatJson({ model, system: 'ผู้ช่วย', user: 'สวัสดี', options: { num_predict: 100 } });
  });
  assert.ok(calls.some((c) => c.url === 'https://openrouter.ai/api/v1/key'));
  const chat = calls.find((c) => c.url === 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(chat.init.headers.Authorization, `Bearer ${ROUTER_KEY}`);
  assert.equal(JSON.parse(chat.init.body).model, 'deepseek/deepseek-chat');
  // ผ่าน OpenRouter ปิดการคิดเสมอ — รุ่นที่คิดก่อนตอบใช้เพดานจนไม่เหลือคำตอบ (16 ธ.ค. 2569)
  assert.deepEqual(JSON.parse(chat.init.body).reasoning, { enabled: false });
  assert.equal(calls.some((c) => c.url.startsWith('https://api.deepseek.com')), false);
});

test('กุญแจ OpenRouter ผิด → ไม่ใช้ แจ้งเหตุบนหน้าเว็บ · งานกลับไปเครื่องบริษัท', async () => {
  await withFake('or-bad', { key: ROUTER_KEY, routerKeyOk: false }, async ({ aiStatus, withTextModel }) => {
    const s = await aiStatus();
    assert.equal(s.deepseek, 'error');
    assert.match(s.deepseek_error, /OpenRouter ไม่รับกุญแจ \(HTTP 401\)/);
    const tried = [];
    await withTextModel(async (m) => { tried.push(m); return m; });
    assert.deepEqual(tried, ['qwen3.5:9b']);
  });
});

test('หน้าตากุญแจบอกที่ส่ง: sk-or- = OpenRouter · อื่น ๆ = DeepSeek', async () => {
  const { aiApiBase, keyCheckUrl, keyProviderName } = await import('../src/core/deepseek-config.js');
  assert.equal(aiApiBase(ROUTER_KEY), 'https://openrouter.ai/api/v1');
  assert.equal(keyCheckUrl(ROUTER_KEY), 'https://openrouter.ai/api/v1/key');
  assert.equal(keyProviderName(` ${ROUTER_KEY} `), 'OpenRouter');
  assert.equal(aiApiBase(FAKE_KEY), 'https://api.deepseek.com');
  assert.equal(keyCheckUrl(FAKE_KEY), 'https://api.deepseek.com/models');
  assert.equal(keyProviderName(FAKE_KEY), 'DeepSeek');
});

// ---- เลือกรุ่นจากหน้า ตั้งค่า › AI (เจ้าของขอ 9 ธ.ค. 2569 "ไม่มีให้เลือกรุ่นหรอ") ----
test('เลือกรุ่นไว้ → ใช้รุ่นนั้น · หน้าเว็บได้รายชื่อรุ่นที่เลือกได้', async () => {
  await withFake('or-choice', { key: ROUTER_KEY, choice: 'deepseek/deepseek-r1', localChat: 'timeout' }, async ({ withTextModel, aiStatus }) => {
    assert.equal(await withTextModel(async (m) => m), 'deepseek:deepseek/deepseek-r1');
    const s = await aiStatus();
    assert.deepEqual(s.deepseek_models, ['deepseek/deepseek-r1', 'deepseek/deepseek-chat']);
    assert.equal(s.deepseek_choice, 'deepseek/deepseek-r1');
  });
});

test('รุ่นที่เลือกไว้ไม่มีในบัญชีแล้ว / เป็นตัวฟรี → ใช้อัตโนมัติ', async () => {
  await withFake('or-choice-gone', { key: ROUTER_KEY, choice: 'deepseek/deepseek-chat:free', localChat: 'timeout' }, async ({ withTextModel }) => {
    assert.equal(await withTextModel(async (m) => m), 'deepseek:deepseek/deepseek-chat');
  });
});

test('ยังไม่วางกุญแจ → ไม่ส่งรายชื่อรุ่น', async () => {
  await withFake('or-nokey-list', { key: null, choice: 'deepseek/deepseek-r1' }, async ({ aiStatus }) => {
    const s = await aiStatus();
    assert.deepEqual(s.deepseek_models, []);
    assert.equal(s.deepseek_choice, null);
  });
});
