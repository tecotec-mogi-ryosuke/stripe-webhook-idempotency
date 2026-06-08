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

本システムでは、**「先行インサートによるロックフリー調停」** アーキテクチャを採用しています。

```

[Stripe Webhook API]
│
▼ (Raw Body 抽出 & 署名検証)
┌────────────────────────────────────────────────────────┐
│ app/api/webhooks/stripe/route.ts │
└────────────────────────────────────────────────────────┘
│
├───► [1番乗りリクエスト] ➔ INSERT INTO processed_webhooks VALUES (eventId) ➔ 【成功】
│ │
│ ▼ (ACID トランザクション)
│ prisma.$transaction([
│ userSubscription.upsert(...),
│ receiptLog.create(...)
│ ]) ➔ 200 OK返却
│
└───► [並行リクエスト / 2番手以降] ➔ INSERT 試行 ➔ ❌ MySQL 一意性制約違反 (P2002)
│
▼ (即座にトラップしてパージ)
ログ出力 & 200 OK (duplicate: true) 返却

```

### コアロジックの3大防衛線

1. **Raw Body の直接解決:** Next.js のデフォルトの JSON 解析を `dynamic = 'force-dynamic'` で回避し、`req.text()` から生のボディを抽出。Stripeの HMAC-SHA256 署名検証を厳格に実行します。
2. **一意性制約（P2002）による先行ロック:** どんなビジネスロジックよりも前に、イベントIDを主キーとして `processed_webhooks` にインサートします。MySQLのコアレベルでインデックスを掴んだ1番手だけが通過し、並行する2番手以降はネットワーク遅延ゼロで即座に弾かれます。
3. **ACID トランザクションの包括ロールバック:** ユーザー権限更新（`upsert`）と監査ログ記録（`create`）を単一の `$transaction` で実行。万が一ビジネスロジック側で予期せぬ例外（外部APIタイムアウト等）が発生した場合は、**先行インサートした管理レコードも含めて完全にロールバック**されます。これにより、Stripeからの次回再送時に「リトライを受け付けられる状態」へクリーンに戻ります。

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

// 1. 冪等性管理テーブル（排他制御 of the core）
model ProcessedWebhook {
  id          String   @id @map("id") @db.VarChar(255) // StripeのイベントID（PRIMARY KEY / UNIQUE）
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
2. **Day 2（運用2日目以降）への配慮:** 「作って終わり」ではなく、インデックス肥大化による性能劣化を防ぐパージバッチスクリプトを設計に組み込んでいる点。
3. **テスト自動化の次元:** 表面的なカバレッジ収集ではなく、分散システムにおいて最も発生しやすく再現が難しい「並行レースコンディション」を Playwright ＋ `Promise.all` で確実にモック化・検証しているエンジニアリングレベルの高さ。
