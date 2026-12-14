// POST /api/onboarding-complete
// body: { token, companyName, adminName, password, industry, employeeCount, employees:[{employeeId,name,dept,email,role}] }
//
// サーバー側（Admin SDK）で以下を実行する。Firestore セキュリティルールの変更は不要。
//   1. トークン検証 + 二重実行防止（Firestoreトランザクションでロック）
//   2. Firebase Auth ユーザー作成 + Custom Claims（companyId / role=admin）設定
//   3. companies / settings / employees を保存（既存データ構造と互換）
//   4. saasCustomers を completed に更新
//   5. 完了メール送信（失敗しても登録自体は成功扱い）

const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}
const db = admin.firestore();
const adminAuth = admin.auth();
const FieldValue = admin.firestore.FieldValue;

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMPLOYEES = 500;
const BATCH_SIZE = 400;
const LOCK_MS = 2 * 60 * 1000; // 処理中ロックの有効時間

function parseBody(req) {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (e) { return {}; }
  }
  return req.body || {};
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fail(res, status, error, message) {
  return res.status(status).json({ error, message });
}

function validate(body) {
  const token = str(body.token, 64);
  if (!/^[a-f0-9]{32}$/.test(token)) {
    return { status: 404, error: 'invalid_token', message: 'URLが無効です。メールのリンクからもう一度アクセスしてください。' };
  }
  const companyName = str(body.companyName, 100);
  if (!companyName) return { status: 400, error: 'invalid_input', message: '企業名を入力してください。' };

  const adminName = str(body.adminName, 50);
  if (!adminName) return { status: 400, error: 'invalid_input', message: '管理者氏名を入力してください。' };

  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 8 || password.length > 128) {
    return { status: 400, error: 'invalid_input', message: 'パスワードは8文字以上で入力してください。' };
  }

  const industry = str(body.industry, 30) || null;
  let est = parseInt(body.employeeCount, 10);
  est = Number.isFinite(est) && est > 0 && est < 10000 ? est : null;

  if (!Array.isArray(body.employees)) {
    return { status: 400, error: 'invalid_input', message: '従業員を1名以上登録してください。' };
  }
  const employees = [];
  const seen = new Set();
  for (const raw of body.employees) {
    const name = str(raw && raw.name, 50);
    if (!name) continue; // 氏名が空の行は無視
    const employeeId = str(raw.employeeId, 32);
    if (!ID_RE.test(employeeId)) {
      return { status: 400, error: 'invalid_input', message: `社員ID「${employeeId}」は使用できません。半角英数字・ハイフン・アンダースコアで32文字以内にしてください。` };
    }
    if (seen.has(employeeId)) {
      return { status: 400, error: 'invalid_input', message: `社員ID「${employeeId}」が重複しています。` };
    }
    seen.add(employeeId);
    const email = str(raw.email, 100);
    if (email && !EMAIL_RE.test(email)) {
      return { status: 400, error: 'invalid_input', message: `「${name}」のメールアドレスの形式が正しくありません。` };
    }
    employees.push({
      employeeId,
      name,
      dept: str(raw.dept, 50),
      email,
      role: raw.role === 'admin' ? 'admin' : 'employee',
    });
  }
  if (employees.length < 1) return { status: 400, error: 'invalid_input', message: '従業員を1名以上登録してください。' };
  if (employees.length > MAX_EMPLOYEES) {
    return { status: 400, error: 'invalid_input', message: `一度に登録できるのは${MAX_EMPLOYEES}名までです。残りは管理画面から追加してください。` };
  }

  return { value: { token, companyName, adminName, password, industry, est, employees } };
}

async function sendEmail({ to, subject, html }) {
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: 'Attendance <noreply@attendance1.com>', to, subject, html }),
    });
    if (!r.ok) console.error('Resend error:', await r.text());
    return r.ok;
  } catch (e) {
    console.error('sendEmail error:', e.message);
    return false;
  }
}

function completionEmailHtml({ companyName, companyId, existingAccount }) {
  const loginNote = existingAccount
    ? '<p style="margin:16px 0 0;font-size:13px;color:#7A8BA0;">このメールアドレスは既存のアカウントをご利用いただけます。ログインには以前設定したパスワードをお使いください。</p>'
    : '';
  return `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h1 style="color:#0e2a55;font-size:22px">利用登録が完了しました</h1>
  <p style="color:#444;line-height:1.8"><strong>${esc(companyName)}</strong> 様の Attendance 利用登録が完了しました。すぐにご利用いただけます。</p>
  <div style="background:#0e2a55;border-radius:12px;padding:20px;margin:24px 0;text-align:center">
    <p style="margin:0 0 8px;color:white;font-weight:bold">企業ID（大切に保管してください）</p>
    <p style="margin:0;color:#12b886;font-size:24px;font-weight:bold;font-family:monospace">${esc(companyId)}</p>
  </div>
  <table style="width:100%;border-collapse:collapse;margin:16px 0">
    <tr><td style="padding:8px;border-bottom:1px solid #e8eff9;color:#666">管理者ダッシュボード</td>
        <td style="padding:8px;border-bottom:1px solid #e8eff9"><a href="https://attendance-three-rose.vercel.app/index.html">開く</a></td></tr>
    <tr><td style="padding:8px;color:#666">従業員打刻アプリ</td>
        <td style="padding:8px"><a href="https://attendance-three-rose.vercel.app/about.html">開く</a></td></tr>
  </table>
  ${loginNote}
  <p style="color:#444;line-height:1.8;font-size:14px">ご不明な点は <a href="mailto:attendance.support1@gmail.com">attendance.support1@gmail.com</a> までご連絡ください。</p>
  <hr style="border:none;border-top:1px solid #e8eff9;margin:24px 0">
  <p style="color:#999;font-size:12px">Attendance | <a href="https://www.attendance1.com">www.attendance1.com</a></p>
</div>`;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', 'Method not allowed');

  const v = validate(parseBody(req));
  if (v.error) return fail(res, v.status, v.error, v.message);
  const { token, companyName, adminName, password, industry, est, employees } = v.value;

  // ── 1. トークン照合 ──
  let custSnap;
  try {
    const q = await db.collection('saasCustomers').where('onboardingToken', '==', token).limit(1).get();
    if (q.empty) return fail(res, 404, 'invalid_token', 'URLが無効です。メールのリンクからもう一度アクセスしてください。');
    custSnap = q.docs[0];
  } catch (err) {
    console.error('token lookup error:', err.message);
    return fail(res, 500, 'server_error', 'サーバーエラーが発生しました。しばらくしてからもう一度お試しください。');
  }
  const ref = custSnap.ref;
  const companyId = custSnap.id;
  const cust = custSnap.data();
  const adminEmail = String(cust.email || '').trim().toLowerCase();
  if (!adminEmail) return fail(res, 500, 'server_error', '申し込み情報に不備があります。サポートへご連絡ください。');

  // ── 2. 二重実行防止（ロック取得）──
  try {
    await db.runTransaction(async (t) => {
      const s = await t.get(ref);
      const d = s.data() || {};
      if (d.onboardingStatus === 'completed') {
        const e = new Error('completed'); e.code = 'completed'; throw e;
      }
      if (d.onboardingStatus === 'processing' && d.processingAt &&
          Date.now() - d.processingAt.toMillis() < LOCK_MS) {
        const e = new Error('busy'); e.code = 'busy'; throw e;
      }
      t.update(ref, { onboardingStatus: 'processing', processingAt: FieldValue.serverTimestamp() });
    });
  } catch (e) {
    if (e.code === 'completed') return fail(res, 409, 'already_completed', 'この登録はすでに完了しています。管理画面からログインしてください。');
    if (e.code === 'busy') return fail(res, 409, 'busy', '登録処理中です。しばらくしてからもう一度お試しください。');
    console.error('lock error:', e.message);
    return fail(res, 500, 'server_error', 'サーバーエラーが発生しました。しばらくしてからもう一度お試しください。');
  }

  const release = () => ref.update({ onboardingStatus: 'pending', processingAt: FieldValue.delete() }).catch(() => {});

  try {
    const companyRef = db.collection('companies').doc(companyId);
    const [companySnap, settingsSnap] = await Promise.all([
      companyRef.get(),
      companyRef.collection('settings').doc('company').get(),
    ]);

    // 既存の別企業のデータを上書きしない（企業ID衝突の保護）
    if (companySnap.exists) {
      const ex = companySnap.data() || {};
      const exEmail = String(ex.adminEmail || '').trim().toLowerCase();
      if (exEmail && exEmail !== adminEmail) {
        await release();
        return fail(res, 409, 'company_exists', 'この企業IDはすでに使用されています。サポートへご連絡ください。');
      }
    }

    // ── 3. Firebase Auth ユーザー + Custom Claims ──
    let user = null;
    try {
      user = await adminAuth.getUserByEmail(adminEmail);
    } catch (e) {
      if (e.code !== 'auth/user-not-found') throw e;
    }

    let existingAccount = false;
    if (user) {
      const c = user.customClaims || {};
      if (c.companyId && c.companyId !== companyId) {
        await release();
        return fail(res, 409, 'email_in_use', 'このメールアドレスは別の企業で使用されています。サポートへご連絡ください。');
      }
      if (c.companyId === companyId) {
        // この登録の途中で失敗した再試行 → 入力された新しいパスワードを反映
        await adminAuth.updateUser(user.uid, { password });
      } else {
        // 既存アカウントに企業を紐づける（パスワードは変更しない）
        existingAccount = true;
      }
    } else {
      user = await adminAuth.createUser({ email: adminEmail, password, displayName: adminName });
    }
    await adminAuth.setCustomUserClaims(user.uid, {
      ...(user.customClaims || {}),
      companyId,
      role: 'admin',
    });

    // ── 4. Firestore 保存（既存のデータ構造に合わせる）──
    const batch = db.batch();

    const companyData = {
      name: companyName,
      adminEmail,
      adminName,
      adminUid: user.uid,
      industry,
      estimatedEmployees: est,
      stripeCustomerId: cust.stripeCustomerId || null,
      stripeSubscriptionId: cust.stripeSubscriptionId || null,
      onboardingCompletedAt: FieldValue.serverTimestamp(),
    };
    if (!companySnap.exists) companyData.createdAt = FieldValue.serverTimestamp();
    batch.set(companyRef, companyData, { merge: true });

    if (!settingsSnap.exists) {
      batch.set(companyRef.collection('settings').doc('company'), {
        companyName,
        headquartersLat: null,
        headquartersLng: null,
        address: '',
        allowedRadius: 100,
        createdAt: FieldValue.serverTimestamp(),
      });
    }

    batch.set(companyRef.collection('settings').doc('subscription'), {
      status: cust.subscriptionStatus || 'trialing',
      stripeSubscriptionId: cust.stripeSubscriptionId || null,
      stripeCustomerId: cust.stripeCustomerId || null,
      trialEnd: cust.trialEnd || null,
      users: cust.users || 1,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    // 従業員（ドキュメントID = 社員ID。既存の onboarding.html と同じ）
    for (let i = 0; i < employees.length; i += BATCH_SIZE) {
      const b = db.batch();
      for (const emp of employees.slice(i, i + BATCH_SIZE)) {
        b.set(companyRef.collection('employees').doc(emp.employeeId), {
          employeeId: emp.employeeId,
          name: emp.name,
          dept: emp.dept,
          email: emp.email,
          role: emp.role,
          hireDate: null,
          googleUid: null,
          status: 'active',
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      await b.commit();
    }

    // ── 5. 完了フラグ ──
    await ref.update({
      onboardingStatus: 'completed',
      onboardingCompletedAt: FieldValue.serverTimestamp(),
      adminUid: user.uid,
      processingAt: FieldValue.delete(),
    });

    // ── 6. 完了メール（失敗しても登録は成功扱い）──
    const emailSent = await sendEmail({
      to: adminEmail,
      subject: '【Attendance】利用登録が完了しました',
      html: completionEmailHtml({ companyName, companyId, existingAccount }),
    });

    return res.status(200).json({ ok: true, companyId, email: adminEmail, emailSent, existingAccount });

  } catch (err) {
    console.error('onboarding-complete error:', err.code || '', err.message);
    await release();
    if (err.code === 'auth/invalid-password' || err.code === 'auth/weak-password') {
      return fail(res, 400, 'invalid_input', 'パスワードが短すぎます。8文字以上で設定してください。');
    }
    return fail(res, 500, 'server_error', '登録中にエラーが発生しました。もう一度お試しください。解決しない場合はサポートへご連絡ください。');
  }
};
