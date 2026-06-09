# Stripe Webhook Exactly-Once Processing System

Next.js 15 (App Router), TypeScript 6, and Prisma 5 をベースに構築された、エンタープライズグレードの Stripe Webhook 冪等性（Exactly-Once）処理プロトタイプです。

Stripe 独自の「At-Least-Once（最低1回配信）」仕様に伴う **「逐次的重複処理（時間差での再送）」** および **「並行レースコンディション（ミリ秒単位の同時スパイク）」** の双方を、分散ロック（Redis等）や重いテーブルロックを一切使用せず、**MySQLの一意性制約（PRIMARY KEY）を活かした最速のロックフリー排他制御**によって完全シャットアウトします。

シニアフルスタックエンジニアとしての「データ整合性への深い理解」「インフラ負荷を考慮した設計思考」を証明するための技術ポートフォリオです。

---

## 🛠️ 技術スタック & バージョンアーキテクチャ

本番運用での実績と堅牢性を最優先し、過渡期の未成熟なバージョン（Prisma 7系のWASMドライバーバグ等）を徹底的に排除した「最適かつ枯れた」技術選定を行っています。

- **Framework:** Next.js 15.5.19 (App Router / Route Handlers)
- **Language:** TypeScript 6.0.3 (Module Resolution: `bundler` 完全に最適化)
- **ORM:** Prisma 5.22.0 (安定版バイナリエンジン運用)
- **Database:** MySQL 8.0 (Docker コンテナ環境 / ポート: 13306)
- **Testing:** Playwright 1.49+ (マルチ非同期並行レースコンディション試験用)
- **Execution:** tsx 4.22.4 (スタンドアロンバッチ高速実行)

---

## 📐 アーキテクチャ & 排他制御メカニズム

ミリ秒単位で全く同時に同一の Webhook イベントが到達した場合、一般的な `SELECT FOR UPDATE` やアプリケーションレベルのチェック（`if (!processed)`）では、コンテキストスイッチの隙を突いた「二重書き込み」を防御できません。

本システムでは、**「インタラクティブ・トランザクションによる先行インサート調停」** アーキテクチャを採用しています。

```

[Stripe Webhook API]
│
▼ (Raw Body 抽出 & 署名検証)
┌────────────────────────────────────────────────────────┐
│ 1. Supported Events Upfront Check (早期リターン) │
└────────────────────────────────────────────────────────┘
│
▼ (関心のあるイベントのみ通過 ➔ DB負荷の最小化)
┌────────────────────────────────────────────────────────┐
│ 2. app/api/webhooks/stripe/route.ts │
│ 👉 prisma.$transaction(async (tx) => { ... }) │
└────────────────────────────────────────────────────────┘
│
├───► [1番乗りリクエスト] ➔ tx.processedWebhook.create() ➔ 【インデックス確保成功】
│ │
│ ▼ (同一TX内で連続実行)
│ ・switch (event.type) 分岐
│ ・tx.userSubscription.upsert()
│ ・tx.receiptLog.create()
│ │
│ ▼【コミット】➔ 200 OK
│
└───► [並行リクエスト / 2番手以降] ➔ tx.processedWebhook.create() 試行
│
▼ ❌ MySQL 一意性制約違反 (P2002)
【自動一括ロールバック】
即座にトラップして 200 OK (duplicate: true)

```

### コアロジックの4大防衛線

1. **Raw Body の直接解決:** Next.js のデフォルトの JSON 解析を `dynamic = 'force-dynamic'` で回避し、`req.text()` から生のボディを抽出。Stripeの HMAC-SHA256 署名検証を厳格に実行します。
2. **関心イベントの早期リターン（Upfront Filter）:** データベースへ接続・トランザクションを開始する前に、自システムが処理すべきイベント種別（`invoice.paid` 等）であるかを配列で前チェック。未知のイベントによる冪等性テーブルの無駄な消費と、DBコネクションプールの枯渇を未然に防ぎます。
3. **完全カプセル化された ACID トランザクション:** 冪等性管理レコードの生成（`create`）から、ビジネスロジック（`upsert` / `update`）、領収ログの記録まですべてを単一の `prisma.$transaction(async (tx) => { ... })` 内に内包。万が一ビジネスロジック側で予期せぬ例外（外部APIのタイムアウト等）が発生した場合、**先行インサートした管理レコードも含めてデータベース機能によって自動で丸ごとロールバック**されます。手動で `delete` クエリを呼び出す不安定なクリーンアップ処理を完全に排除しています。
4. **一意性制約（P2002）による並行ブロック:** ミリ秒単位で到達した重複リクエストは、トランザクション内の最初のアクションである一意性インサートの段階で MySQL コアレベルで弾かれ、安全に `200 OK (duplicate: true)` へルーティングされます。

---

## 🗄️ データベース・スキーマ設計 (`schema.prisma`)

```prisma
datasource db {
  provider = "mysql"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
}

enum SubscriptionStatus {
  active
  inactive
}

// 1. 冪等性管理テーブル（排他制御の核）
model ProcessedWebhook {
  id          String   @id @map("id") @db.VarChar(255) // StripeのイベントID（PRIMARY KEYにより物理レベルでUNIQUEインデックス付与）
  processedAt DateTime @default(now()) @map("processed_at")

  @@map("processed_webhooks")
}

// 2. ユーザーサブスクリプション（ビジネスロジック対象）
model UserSubscription {
  userId     String             @id @map("user_id") @db.VarChar(255)
  status     SubscriptionStatus @map("status")
  limitQuota Int                @map("limit_quota")
  planRank   String             @map("plan_rank") @db.VarChar(255)
  updatedAt  DateTime           @updatedAt @map("updated_at")

  @@map("user_subscriptions")
}

// 3. 領収ログ（会計監査対象）
model ReceiptLog {
  id        String   @id @map("id") @db.VarChar(255)
  userId    String   @map("user_id") @db.VarChar(255)
  eventId   String   @map("event_id") @db.VarChar(255)
  amount    Int      @map("amount")
  createdAt DateTime @default(now()) @map("created_at")

  @@map("receipt_logs")
}

```

---

## ⚡ 運用フェーズの設計：90日経過レコードの自動パージ

一意性制約を用いた排他制御の唯一の弱点は、長期間の運用により `processed_webhooks` テーブルのレコード数が数千万件規模へ無限に肥大化することです。B-Treeインデックスサイズが MySQL の `innodb_buffer_pool_size` を超過すると、書き込み性能が徐々に劣化します。

Stripeの再送アルゴリズムは最長でも「数日間」であるため、実務上は過去90日分の履歴が保持されていれば冪等性は完全に保証されます。

本リポジトリでは、不要になった古い管理レコードをバルク削除（`deleteMany`）し、インデックスの健康状態を常に最高レベルに維持するための**スタンドアロン・パージバッチスクリプト**（`scripts/purge-webhooks.ts`）を内包しています。

---

## 🧪 品質保証：並行レースコンディション自動テスト

通常のE2Eテストや単体テスト（1回投げて、終わったらもう1回投げる逐次的テスト）では、マルチスレッドや非同期I/Oの隙を突いて発生する並行コンディションのバグを検出できません。

本プロジェクトでは、**Playwright の非同期HTTPクライアントと JavaScript の `Promise.all` を結合**し、**「全く同じイベントIDを持つ3件のリクエストを、極小のミリ秒単位のインターバルなしで同時にサーバーへ撃ち込む」** という過酷な疑似負荷テストを自動化しています。

### テスト実行時のアサーション（仕様書保証）

1. 3件のうち、データベースのインデックスを最初に掴んだ「1件だけ」が正常処理（`received: true`）されること。
2. 残りの「2件」は一意性制約エラー（`P2002`）として安全に検知され、重複判定（`duplicate: true`）となること。
3. Stripeの再送アルゴリズムを無駄にトリガーさせないため、弾かれたリクエストも含めて**すべてのレスポンスが「HTTP 200 OK」を返答**していること。

---

## 🚀 起動・検証コマンド

### 1. 環境構築 & マイグレーション

```bash
# 依存関係のクリーンインストール
npm install

# ローカルデータベース（Docker）の起動
docker-compose up -d

# 安定版Prismaエンジンによるマイグレーション実行（※初回は一時的にrootユーザー接続を推奨）
npx prisma migrate dev --name init_stripe_webhook_tables

```

### 2. 開発サーバーの起動

```bash
npm run dev

```

### 3. パージバッチスクリプトの実行

```bash
npx tsx scripts/purge-webhooks.ts

```

### 4. 並行レースコンディション自動テストの実行

```bash
npx playwright test

```

### 5. プロダクションビルドの検証

```bash
npm run build

```

---

## 🎯 シニアエンジニア面接における評価ポイント（ポートフォリオ解説）

1. **技術選定の合理性:** 最新の Prisma 7系における WASM 接続バグを予見し、プロダクションレディな 5系へダウングレードして進めるという、意思決定のプロフェッショナルさを提示。
2. **完全自動ロールバックの徹底:** 冪等性管理レコードのインサートからビジネスロジックまでを単一のインタラクティブ・トランザクション（`prisma.$transaction`）で完全包摂。分散システムにおける「手動クリーンアップ漏れによるデータ不整合バグ」を根本から排除。
3. **Prismaの内部挙動に対する深い理解:** `userSubscription.upsert` が非アトミックであるリスクを正確に把握した上で、「先行する主キーインサートでスレッド排他が完了しているため安全である」という明確な技術的根拠を提示可能。
4. **Day 2（運用2日目以降）への配慮:** インデックス肥大化による性能劣化を防ぐパージバッチスクリプトを堅牢な設計（try-catch-finally, $disconnect）で組み込んでいる点。
5. **テスト自動化の次元:** 表面的なカバレッジ収集ではなく、分散システムにおいて最も発生しやすく再現が難しい「並行レースコンディション」を Playwright ＋ `Promise.all` で確実にモック化・検証しているエンジニアリングレベルの高さ。
