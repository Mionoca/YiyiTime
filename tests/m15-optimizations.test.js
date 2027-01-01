'use strict';

/**
 * M15 + M15.1 优化回归测试（文档第 18 章）：
 * 1. 记账本查看被拒提示 + 可填拒绝理由 + 阅后消失（ledger.ackReject、首页与账本页消息条、防旧记录反超）；
 * 2. 愿望清单首页卡片右上角待完成角标；
 * 3. 一起变好首页卡片区分「待我认领」「等TA认领」「未完成」三态标志；
 * 4. 任务发布分单次任务 / 每日更新任务（按服务端自然日自动刷新）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHarness } = require('./helpers/cloud-entry');
const pageHelper = require('./helpers/client-page');

const ROOT = path.join(__dirname, '..');
const A = 'oM15_A_000000000001';
const B = 'oM15_B_000000000002';
const COUPLE_ID = 'c_0000000000000015';
const DAY1 = new Date('2026-12-30T08:00:00.000Z');

function boundHarness() {
  const h = createHarness();
  h.reset({
    users: [
      { _id: A, nickname: '小怡', avatarFileID: '', coupleId: COUPLE_ID, profileComplete: true },
      { _id: B, nickname: '阿安', avatarFileID: '', coupleId: COUPLE_ID, profileComplete: true },
    ],
    couples: [
      { _id: COUPLE_ID, memberOpenids: [A, B], startDate: '2024-05-20', status: 'active' },
    ],
  }, A);
  return h;
}

// ── 1. 记账本被拒提示 + 拒绝理由 + 阅后消失 ─────────────────────────────────

test('M15-1 服务端：拒绝查看申请可填理由，未读时首页与账本页均有提示，ackReject 后消失且幂等', async () => {
  const h = boundHarness();

  const reqRes = await h.callAs(A, 'ledger.requestView', { scope: 'temp' });
  assert.strictEqual(reqRes.ok, true, JSON.stringify(reqRes));
  const requestId = reqRes.data.request.requestId;

  // 超过 50 字应被拦
  const tooLong = await h.callAs(B, 'ledger.decideView', {
    requestId,
    approve: false,
    rejectReason: '理'.repeat(51),
  });
  assert.strictEqual(tooLong.ok, false);
  assert.strictEqual(tooLong.code, 'TEXT_TOO_LONG');

  // 正常拒绝并填写理由
  const rej = await h.callAs(B, 'ledger.decideView', {
    requestId,
    approve: false,
    rejectReason: '  先整理一下这个月账单  ',
  });
  assert.strictEqual(rej.ok, true, JSON.stringify(rej));
  assert.strictEqual(rej.data.request.status, 'rejected');
  assert.strictEqual(rej.data.request.rejectReason, '先整理一下这个月账单');
  assert.strictEqual(rej.data.request.rejectReadAt, null);

  // 未读前：首页与 viewRequests 都带 unreadRejection；ledger.list 带 rejected + rejectRead=false
  const homeUnread = await h.callAs(A, 'home.get');
  assert.strictEqual(homeUnread.data.ledgerAccess.unreadRejection.requestId, requestId);
  assert.strictEqual(homeUnread.data.ledgerAccess.unreadRejection.rejectReason, '先整理一下这个月账单');
  // 拒绝方（B）不该看到「我被拒」
  const homeB = await h.callAs(B, 'home.get');
  assert.strictEqual(homeB.data.ledgerAccess.unreadRejection, null);

  const reqsUnread = await h.callAs(A, 'ledger.viewRequests');
  assert.strictEqual(reqsUnread.data.unreadRejection.requestId, requestId);
  assert.strictEqual(reqsUnread.data.unreadRejection.rejectReason, '先整理一下这个月账单');

  const listUnread = await h.callAs(A, 'ledger.list', { who: 'partner' });
  assert.strictEqual(listUnread.ok, true);
  assert.deepStrictEqual(listUnread.data.items, []);
  assert.strictEqual(listUnread.data.permission.status, 'rejected');
  assert.strictEqual(listUnread.data.permission.rejectReason, '先整理一下这个月账单');
  assert.strictEqual(listUnread.data.permission.rejectRead, false);

  // 越权校验：主人 B 不能帮申请人 A 标已读
  const badAck = await h.callAs(B, 'ledger.ackReject', { requestId });
  assert.strictEqual(badAck.ok, false);
  assert.strictEqual(badAck.code, 'FORBIDDEN');

  // 申请人 A 标已读，再点一次幂等
  const ack1 = await h.callAs(A, 'ledger.ackReject', { requestId });
  assert.strictEqual(ack1.ok, true);
  assert.ok(ack1.data.request.rejectReadAt);
  const ack2 = await h.callAs(A, 'ledger.ackReject', { requestId });
  assert.strictEqual(ack2.ok, true);
  assert.strictEqual(ack2.data.request.rejectReadAt, ack1.data.request.rejectReadAt);

  // 已读后：首页与 viewRequests 的 unreadRejection 全部消失，list 中 rejectRead=true
  const homeRead = await h.callAs(A, 'home.get');
  assert.strictEqual(homeRead.data.ledgerAccess.unreadRejection, null);
  const reqsRead = await h.callAs(A, 'ledger.viewRequests');
  assert.strictEqual(reqsRead.data.unreadRejection, null);
  const listRead = await h.callAs(A, 'ledger.list', { who: 'partner' });
  assert.strictEqual(listRead.data.permission.rejectRead, true);

  // 被拒后允许重新申请，新申请恢复为 pending 且清空理由
  const reReq = await h.callAs(A, 'ledger.requestView', { scope: 'permanent' });
  assert.strictEqual(reReq.ok, true);
  const listPending = await h.callAs(A, 'ledger.list', { who: 'partner' });
  assert.strictEqual(listPending.data.permission.status, 'pending');
  assert.strictEqual(listPending.data.permission.rejectReason, '');
});

test('M15-1 边界：未读被拒后直接重新申请，旧被拒提示自动消除；之后再 ack 旧记录不会反超新申请', async () => {
  const h = boundHarness();
  const r1 = await h.callAs(A, 'ledger.requestView', { scope: 'temp' });
  const id1 = r1.data.request.requestId;
  await h.callAs(B, 'ledger.decideView', { requestId: id1, approve: false, rejectReason: '先等等' });

  // 把旧记录时间拨早 1 分钟，确保新申请 requestedAt/updatedAt 严格更新
  const earlier = new Date(Date.now() - 60000);
  await h.fake().db.collection('ledger_view_grants').doc(id1).update({
    data: { requestedAt: earlier, updatedAt: earlier },
  });

  // 未点开旧提示直接重新申请
  const r2 = await h.callAs(A, 'ledger.requestView', { scope: 'permanent' });
  assert.strictEqual(r2.ok, true);
  const homeAfterReReq = await h.callAs(A, 'home.get');
  assert.strictEqual(homeAfterReReq.data.ledgerAccess.unreadRejection, null, '新申请发出后旧被拒提示不该再出现');

  // 即使延迟对旧记录 ackReject，也不该把旧记录顶到新申请前面
  const lateAck = await h.callAs(A, 'ledger.ackReject', { requestId: id1 });
  assert.strictEqual(lateAck.ok, true);
  const listAfterLateAck = await h.callAs(A, 'ledger.list', { who: 'partner' });
  assert.strictEqual(listAfterLateAck.data.permission.status, 'pending');
  assert.strictEqual(listAfterLateAck.data.permission.requestId, r2.data.request.requestId);
});

test('M15-1 服务端：拒绝时不填理由也允许，rejectReason 为空串', async () => {
  const h = boundHarness();
  const reqRes = await h.callAs(A, 'ledger.requestView', { scope: 'temp' });
  assert.strictEqual(reqRes.ok, true);
  const rej = await h.callAs(B, 'ledger.decideView', {
    requestId: reqRes.data.request.requestId,
    approve: false,
  });
  assert.strictEqual(rej.ok, true);
  assert.strictEqual(rej.data.request.status, 'rejected');
  assert.strictEqual(rej.data.request.rejectReason, '');

  const listRes = await h.callAs(A, 'ledger.list', { who: 'partner' });
  assert.strictEqual(listRes.data.permission.status, 'rejected');
  assert.strictEqual(listRes.data.permission.rejectReason, '');
});

test('M15-1 客户端：记账本页拒绝填理由 + 申请人点开提示条看理由后调 ackReject 消失', async () => {
  const calls = [];
  const storage = {};
  pageHelper.installWx({
    showToast: () => {},
    getStorageSync: (k) => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: (k) => { delete storage[k]; },
  });
  const api = require('../miniprogram/utils/api');
  const origCall = api.call;
  api.call = async (action, payload) => {
    calls.push({ action, payload });
    if (action === 'ledger.list') {
      return {
        who: payload && payload.who === 'partner' ? 'partner' : 'me',
        bound: true,
        month: '2026-12',
        todayKey: '2026-12-30',
        items: [],
        summary: { total: 0, count: 0 },
        permission: payload && payload.who === 'partner'
          ? {
            requestId: 'lg_1',
            status: 'rejected',
            scope: 'temp',
            rejectReason: '过两天给你看',
            rejectRead: false,
            decidedAt: DAY1.toISOString(),
            requestedAt: DAY1.toISOString(),
            expiresAt: null,
          }
          : null,
      };
    }
    if (action === 'ledger.viewRequests') {
      return {
        incoming: [],
        outgoing: [],
        granted: [],
        mine: [],
        canViewPartner: false,
        unreadRejection: { requestId: 'lg_1', rejectReason: '过两天给你看', decidedAt: DAY1.toISOString() },
      };
    }
    if (action === 'ledger.ackReject') {
      return { request: { requestId: payload.requestId, status: 'rejected', rejectReadAt: DAY1.toISOString() } };
    }
    return { request: { requestId: 'lg_1', status: 'rejected', rejectReason: '过两天给你看' } };
  };

  try {
    storage.me_identity = { openid: A, coupleId: COUPLE_ID };
    const page = pageHelper.instantiate(pageHelper.loadPage('miniprogram/pages/ledger/index.js'));
    await page.load();

    // 主人点拒绝：先弹理由弹层，不直接发请求
    await page.onDecideView({ currentTarget: { dataset: { id: 'lg_1', approve: '0' } } });
    assert.strictEqual(page.data.rejectOpen, true);
    assert.strictEqual(page.data.rejectRequestId, 'lg_1');
    assert.strictEqual(calls.filter((c) => c.action === 'ledger.decideView').length, 0);

    // 填理由并确认拒绝
    page.onRejectInput({ detail: { value: '  过两天给你看  ' } });
    await page.onConfirmReject();
    const decide = calls.find((c) => c.action === 'ledger.decideView');
    assert.deepStrictEqual(decide.payload, {
      requestId: 'lg_1',
      approve: false,
      rejectReason: '过两天给你看',
    });
    assert.strictEqual(page.data.rejectOpen, false);

    // 切到 TA 的账本：看到未读被拒提示条与拒绝理由
    page.onSwitchWho({ currentTarget: { dataset: { who: 'partner' } } });
    await page.loadingPromise;
    assert.strictEqual(page.data.access.status, 'rejected');
    assert.strictEqual(page.data.access.rejectRead, false);
    assert.strictEqual(page.data.unreadRejection.requestId, 'lg_1');

    // 点开查看拒绝理由：打开详情弹层 + 调 ledger.ackReject + 提示条消失 + 快照同步 rejectRead=true
    await page.onOpenRejectDetail();
    assert.strictEqual(page.data.rejectDetailOpen, true);
    assert.strictEqual(page.data.rejectDetail.rejectReason, '过两天给你看');
    assert.strictEqual(page.data.unreadRejection, null);
    assert.strictEqual(page.data.access.rejectRead, true);
    const ack = calls.find((c) => c.action === 'ledger.ackReject');
    assert.deepStrictEqual(ack.payload, { requestId: 'lg_1' });

    const cache = require('../miniprogram/utils/permission-cache');
    const snap = cache.read();
    assert.strictEqual(snap.status, 'rejected');
    assert.strictEqual(snap.rejectRead, true);

    page.onCloseRejectDetail();
    assert.strictEqual(page.data.rejectDetailOpen, false);
  } finally {
    api.call = origCall;
    pageHelper.restoreWx();
  }
});

test('M15-1 首页客户端：展示被拒提示条，点开查看理由后调 ledger.ackReject 消失', async () => {
  const calls = [];
  pageHelper.installWx({
    showToast: () => {},
    getStorageSync: () => null,
    setStorageSync: () => {},
  });
  const api = require('../miniprogram/utils/api');
  const origCall = api.call;
  api.call = async (action, payload) => {
    calls.push({ action, payload });
    return { request: { requestId: payload.requestId, rejectReadAt: DAY1.toISOString() } };
  };
  try {
    const homePage = pageHelper.instantiate(pageHelper.loadPage('miniprogram/pages/home/index.js'));
    const patch = homePage.derive({
      couple: { coupleId: COUPLE_ID, startDate: '2024-05-20', daysTogether: 10 },
      todayKey: '2026-12-30',
      partner: { nickname: '阿安' },
      ledgerAccess: {
        pendingIncoming: 0,
        approvedIncoming: 0,
        canViewPartner: false,
        unreadRejection: { requestId: 'lg_home_1', rejectReason: '还在整理', decidedAt: DAY1.toISOString() },
      },
    });
    homePage.setData(patch);
    assert.strictEqual(homePage.data.ledgerRejectNotice.requestId, 'lg_home_1');

    await homePage.onTapLedgerRejectNotice();
    assert.strictEqual(homePage.data.ledgerRejectSheet, true);
    assert.strictEqual(homePage.data.ledgerRejectDetail.rejectReason, '还在整理');
    assert.strictEqual(homePage.data.ledgerRejectNotice, null);
    assert.deepStrictEqual(calls.find((c) => c.action === 'ledger.ackReject').payload, { requestId: 'lg_home_1' });

    homePage.onCloseLedgerReject();
    assert.strictEqual(homePage.data.ledgerRejectSheet, false);
  } finally {
    api.call = origCall;
    pageHelper.restoreWx();
  }
});

// ── 2 & 3. 首页愿望清单与一起变好卡片右上角标志（区分待我认领 vs 等TA认领）──

test('M15-2 & 3 服务端与首页：区分「待我认领」与「等TA认领」及「未完成」三态标志', async () => {
  const h = boundHarness();

  // 2 个愿望：1 完成，1 未完成
  const w1 = await h.callAs(A, 'wish.add', { title: '去看海' });
  await h.callAs(A, 'wish.add', { title: '学做蛋糕' });
  await h.callAs(A, 'wish.setDone', { wishId: w1.data.wish.wishId, done: true });

  // 一起变好：
  // - 1 条 A 起草的待认领（对 A 是「等TA认领」，对 B 是「待我认领」）
  // - 1 条进行中单次
  // - 1 条今日已打卡每日
  // - 1 条今日未打卡每日
  await h.callAs(A, 'growth.add', { title: 'A起草的待认领', category: 'learn', mode: 'once' });
  const gOnce = await h.callAs(A, 'growth.add', { title: '单次进行中', category: 'sport', mode: 'once' });
  await h.callAs(B, 'growth.confirm', { taskId: gOnce.data.task.taskId });

  const gDailyDone = await h.callAs(A, 'growth.add', { title: '每日已打卡', category: 'habit', mode: 'daily' });
  await h.callAs(B, 'growth.confirm', { taskId: gDailyDone.data.task.taskId });
  await h.callAs(A, 'growth.done', { taskId: gDailyDone.data.task.taskId });

  const gDailyTodo = await h.callAs(A, 'growth.add', { title: '每日待打卡', category: 'habit', mode: 'daily' });
  await h.callAs(B, 'growth.confirm', { taskId: gDailyTodo.data.task.taskId });

  // A（起草者）视角：没有「等我认领」，有 1 件「等TA认领」，2 件「未完成」
  const homeA = await h.callAs(A, 'home.get');
  assert.strictEqual(homeA.ok, true);
  assert.strictEqual(homeA.data.wish.total, 2);
  assert.strictEqual(homeA.data.wish.done, 1);
  assert.strictEqual(homeA.data.growth.awaitingConfirm, false, '自己起草的不能算「等你认领」');
  assert.strictEqual(homeA.data.growth.awaitingMyConfirmCount, 0);
  assert.strictEqual(homeA.data.growth.awaitingPartnerConfirmCount, 1);
  assert.strictEqual(homeA.data.growth.undoneCount, 2);

  // B（伴侣）视角：有 1 件「等我认领」，0 件「等TA认领」，2 件「未完成」
  const homeB = await h.callAs(B, 'home.get');
  assert.strictEqual(homeB.data.growth.awaitingConfirm, true);
  assert.strictEqual(homeB.data.growth.awaitingMyConfirmCount, 1);
  assert.strictEqual(homeB.data.growth.awaitingPartnerConfirmCount, 0);
  assert.strictEqual(homeB.data.growth.undoneCount, 2);

  // 客户端 derive 校验：两边文案与角标数精确区分
  pageHelper.installWx({});
  try {
    const homePage = pageHelper.instantiate(pageHelper.loadPage('miniprogram/pages/home/index.js'));
    const patchA = homePage.derive(homeA.data);
    assert.strictEqual(patchA.wishUndone, 1);
    assert.strictEqual(patchA.growthAwaiting, false);
    assert.strictEqual(patchA.growthAwaitingCount, 0);
    assert.strictEqual(patchA.growthAwaitingPartnerCount, 1);
    assert.strictEqual(patchA.growthUndoneCount, 2);
    assert.ok(patchA.growthSub.includes('等 TA 认领'), '起草方副标题应提示「等 TA 认领」：' + patchA.growthSub);
    assert.ok(!patchA.growthSub.includes('等你认领'), '起草方不能提示「等你认领」');

    const patchB = homePage.derive(homeB.data);
    assert.strictEqual(patchB.growthAwaiting, true);
    assert.strictEqual(patchB.growthAwaitingCount, 1);
    assert.strictEqual(patchB.growthAwaitingPartnerCount, 0);
    assert.ok(patchB.growthSub.includes('有事等你认领'), '伴侣副标题应提示「有事等你认领」：' + patchB.growthSub);
  } finally {
    pageHelper.restoreWx();
  }

  // WXML 静态校验：愿望卡待完成角标 + 一起变好三态角标
  const homeWxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/home/index.wxml'), 'utf8');
  assert.ok(homeWxml.includes('grid__item--wish'), '愿望卡片应带定位类');
  assert.ok(homeWxml.includes('待完成 {{wishUndone}}'), '愿望卡片右上角应显示待完成数量');
  assert.ok(homeWxml.includes('grid__badge--confirm'), '一起变好卡片应有待我认领标志');
  assert.ok(homeWxml.includes('grid__badge--waiting'), '一起变好卡片应有等TA认领标志');
  assert.ok(homeWxml.includes('grid__badge--undone'), '一起变好卡片应有未完成标志');
});

// ── 4. 任务发布分单次任务 / 每日更新任务 ──────────────────────────────────

test('M15-4 服务端：每日任务打卡保持 active，同日幂等，跨天自动刷新为待完成', async () => {
  const h = boundHarness();

  // 非法 mode 拒绝
  const badMode = await h.callAs(A, 'growth.add', { title: '早睡', category: 'habit', mode: 'weekly' });
  assert.strictEqual(badMode.ok, false);
  assert.strictEqual(badMode.code, 'INVALID_INPUT');

  // 起草每日任务直接持久化为 daily（不依赖数据库预建字段）
  const addedDaily = await h.callAs(A, 'growth.add', { title: '每日阅读 15 分钟', category: 'learn', mode: 'daily' });
  assert.strictEqual(addedDaily.ok, true);
  assert.strictEqual(addedDaily.data.task.mode, 'daily');
  const listAfterAdd = await h.callAs(A, 'growth.list');
  assert.strictEqual(listAfterAdd.data.items[0].mode, 'daily');
  await h.callAs(A, 'growth.remove', { taskId: addedDaily.data.task.taskId });

  // 起草单次任务，待认领时允许切换为每日任务
  const added = await h.callAs(A, 'growth.add', { title: '每天喝 8 杯水', category: 'habit', mode: 'once' });
  assert.strictEqual(added.ok, true);
  assert.strictEqual(added.data.task.mode, 'once');
  const taskId = added.data.task.taskId;

  const switched = await h.callAs(A, 'growth.update', { taskId, mode: 'daily' });
  assert.strictEqual(switched.ok, true);
  assert.strictEqual(switched.data.task.mode, 'daily');

  // 对方认领后不允许再改任务类型
  await h.callAs(B, 'growth.confirm', { taskId });
  const lockedSwitch = await h.callAs(A, 'growth.update', { taskId, mode: 'once' });
  assert.strictEqual(lockedSwitch.ok, false);
  assert.strictEqual(lockedSwitch.code, 'GROWTH_STATE_INVALID');

  // 第 1 天打卡：保持 active，doneToday=true，doneDays=1
  const done1 = await h.callAs(A, 'growth.done', { taskId });
  assert.strictEqual(done1.ok, true);
  assert.strictEqual(done1.data.task.status, 'active');
  assert.strictEqual(done1.data.task.doneToday, true);
  assert.strictEqual(done1.data.task.doneDays, 1);
  assert.ok(done1.data.task.lastDoneDate);

  // 同一天重复打卡：幂等，doneDays 不增加
  const done1Again = await h.callAs(B, 'growth.done', { taskId });
  assert.strictEqual(done1Again.ok, true);
  assert.strictEqual(done1Again.data.task.doneDays, 1);

  const listDay1 = await h.callAs(A, 'growth.list');
  assert.strictEqual(listDay1.data.stats.undoneCount, 0);

  // 模拟跨天：把 lastDoneDate 设为前一天，服务端实时判定今日未完成
  await h.fake().db.collection('growth_tasks').doc(taskId).update({
    data: { lastDoneDate: '2020-01-01' },
  });

  const listDay2 = await h.callAs(A, 'growth.list');
  assert.strictEqual(listDay2.data.items[0].doneToday, false);
  assert.strictEqual(listDay2.data.items[0].doneDays, 1);
  assert.strictEqual(listDay2.data.stats.undoneCount, 1);

  const homeDay2 = await h.callAs(A, 'home.get');
  assert.strictEqual(homeDay2.data.growth.undoneCount, 1);

  // 新的一天再次打卡：doneDays 累增到 2
  const done2 = await h.callAs(B, 'growth.done', { taskId });
  assert.strictEqual(done2.ok, true);
  assert.strictEqual(done2.data.task.doneToday, true);
  assert.strictEqual(done2.data.task.doneDays, 2);
});

test('M15-4 客户端：发布页可选单次/每日任务，认领后编辑锁定任务类型，卡片正确展示每日态', async () => {
  const calls = [];
  pageHelper.installWx({ showToast: () => {} });
  const api = require('../miniprogram/utils/api');
  const origCall = api.call;
  api.call = async (action, payload) => {
    calls.push({ action, payload });
    if (action === 'growth.list') {
      return {
        items: [
          {
            taskId: 'g_daily_1',
            title: '每天散步 20 分钟',
            category: 'sport',
            mode: 'daily',
            doneToday: false,
            doneDays: 3,
            status: 'active',
            createdByMe: true,
          },
          {
            taskId: 'g_daily_2',
            title: '每天早睡',
            category: 'habit',
            mode: 'daily',
            doneToday: true,
            doneDays: 5,
            status: 'active',
            createdByMe: true,
          },
        ],
        stats: { inFlight: 2, awaitingConfirm: 0, awaitingMyConfirm: 0, awaitingPartnerConfirm: 0, undoneCount: 1, archivedCount: 0 },
      };
    }
    return { task: { taskId: 'g_new', mode: 'daily' } };
  };

  try {
    const page = pageHelper.instantiate(pageHelper.loadPage('miniprogram/pages/growth/index.js'));
    await page.load();

    // 列表装饰检查
    assert.strictEqual(page.data.items[0].statusText, '今日待完成');
    assert.strictEqual(page.data.items[0].canDone, true);
    assert.strictEqual(page.data.items[0].doneBtnText, '今日完成');
    assert.strictEqual(page.data.items[1].statusText, '今日已完成');
    assert.strictEqual(page.data.items[1].canDone, false);
    assert.ok(page.data.items[1].dailyDoneHint.includes('明天 00:00 自动刷新'));

    // 发布时选择每日更新
    page.onAdd();
    assert.strictEqual(page.data.form.mode, 'once');
    page.onPickMode({ currentTarget: { dataset: { key: 'daily' } } });
    assert.strictEqual(page.data.form.mode, 'daily');
    page.setData({ 'form.title': '每日复盘 3 分钟' });
    await page.onSubmit();

    const add = calls.find((c) => c.action === 'growth.add');
    assert.strictEqual(add.payload.mode, 'daily');

    // 编辑已认领任务：类型锁定，不能切换
    page.onEdit({ detail: { task: page.data.items[0] } });
    assert.strictEqual(page.data.editingLockedMode, true);
    page.onPickMode({ currentTarget: { dataset: { key: 'once' } } });
    assert.strictEqual(page.data.form.mode, 'daily');
  } finally {
    api.call = origCall;
    pageHelper.restoreWx();
  }
});
