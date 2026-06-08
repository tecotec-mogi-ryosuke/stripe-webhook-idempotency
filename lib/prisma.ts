import { PrismaClient } from '@prisma/client';

// globalThis の型定義を拡張し、開発環境での再利用を可能にする
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

// 既存のインスタンスがあればそれを使い、なければ新規生成する（シングルトン）
export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });

// 開発環境（Next.jsのホットリロード環境）に限り、グローバルオブジェクトにインスタンスを退避
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
