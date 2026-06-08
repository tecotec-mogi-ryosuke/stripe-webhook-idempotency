import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('[Purge Batch] 期限切れWebhook履歴のパージ処理を開始します...');

  // 現在時刻から90日前（仕様書準拠）の基準日時を算出
  const retentionDays = 90;
  const targetDate = new Date();
  targetDate.setDate(targetDate.getDate() - retentionDays);

  console.log(`[Purge Batch] 基準日時: ${targetDate.toISOString()} 以前のレコードを削除対象とします。`);

  try {
    // processedAt が基準日時より前（Lesser Than）のレコードを一括削除
    const deleteResult = await prisma.processedWebhook.deleteMany({
      where: {
        processedAt: {
          lt: targetDate,
        },
      },
    });

    console.log(`[Purge Batch] 処理成功: 計 ${deleteResult.count} 件の古いWebhook管理レコードを安全に削除しました。`);
  } catch (error: any) {
    console.error(`[Purge Batch Error] パージ処理中に予期せぬエラーが発生しました: ${error.message}`);
    process.exit(1);
  } finally {
    // データベース接続をクリーンに解放
    await prisma.$disconnect();
    console.log('[Purge Batch] データベース接続をクローズしました。');
  }
}

// スクリプトの実行
main();
