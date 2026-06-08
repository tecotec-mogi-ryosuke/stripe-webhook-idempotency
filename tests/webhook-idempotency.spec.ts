import { test, expect } from '@playwright/test';

test.describe('Stripe Webhook 冪等性（Exactly-Once）並行レースコンディションテスト', () => {
  test('ミリ秒単位の同時並行リクエストが到達しても、1件のみ成功し、残りは安全に重複検知されること', async ({
    request,
  }) => {
    // 毎回一意なテスト用イベントIDを生成（過去のテストデータとの衝突を避ける）
    const concurrentEventId = `evt_concurrent_${Date.now()}`;

    // 送信する共通のペイロード
    const payload = {
      id: concurrentEventId,
      type: 'invoice.payment_succeeded',
      data: {
        object: {
          id: `in_concurrent_${Date.now()}`,
          customer: 'cus_concurrent_999',
          subscription: 'sub_concurrent_999',
          amount_paid: 12000,
        },
      },
    };

    console.log(`[Test Setup] 同一イベントID (${concurrentEventId}) のリクエストを3件同時に送信します...`);

    // Promise.all を用い、イベントループ上で3件のリクエストを完全に「同時に」撃ち込む
    // これによりサーバーレス環境の並行レースコンディションをローカルで人工的に完全再現
    const ArrayOfPromises = [
      request.post('/api/webhooks/stripe', {
        headers: { 'stripe-signature': 't=123456,v1=dummy_signature' },
        data: payload,
      }),
      request.post('/api/webhooks/stripe', {
        headers: { 'stripe-signature': 't=123456,v1=dummy_signature' },
        data: payload,
      }),
      request.post('/api/webhooks/stripe', {
        headers: { 'stripe-signature': 't=123456,v1=dummy_signature' },
        data: payload,
      }),
    ];

    // 3つの並行リクエストを一斉に実行し、レスポンスを配列として受け取る
    const responses = await Promise.all(ArrayOfPromises);

    // 3つのレスポンスのステータスコードをパース
    const jsonBodies = await Promise.all(responses.map((res) => res.json()));

    // 成功したリクエスト（received: true）と、重複検知で弾かれたリクエスト（duplicate: true）の数を集計
    const successCount = jsonBodies.filter((body) => body.received === true).length;
    const duplicateCount = jsonBodies.filter((body) => body.duplicate === true).length;

    console.log(`[Test Result] 3件中の集計結果 -> 成功: ${successCount} 件, 重複ブロック: ${duplicateCount} 件`);

    // 【厳格なアサーション（仕様書保証）】
    // どんなに同時に届いても、最初にデータベースのインデックスを掴んだ「1件だけ」が成功（200 OK）していなければならない
    expect(successCount).toBe(1);

    // 残りの「2件」は、一意性制約エラー（P2002）によって安全に duplicate 判定されていなければならない
    expect(duplicateCount).toBe(2);

    // すべての並行リクエストがHTTPステータス 200（Stripeの再送を防ぐ仕様）を返していることを確認
    for (const res of responses) {
      expect(res.status()).toBe(200);
    }
  });
});
