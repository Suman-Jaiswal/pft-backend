-- CreateTable
CREATE TABLE "StashDeduction" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,

    CONSTRAINT "StashDeduction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_stash_deduction_tenant_created" ON "StashDeduction"("tenantId", "createdAt");
