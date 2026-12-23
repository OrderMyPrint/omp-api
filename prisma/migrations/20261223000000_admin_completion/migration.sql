-- CreateEnum
CREATE TYPE "ArtworkStatus" AS ENUM ('UPLOADING', 'CHECK_FAILED', 'IN_REVIEW', 'APPROVED', 'REVISION_REQUESTED', 'REJECTED', 'SUPERSEDED', 'WAIVED');

-- CreateEnum
CREATE TYPE "InvoiceType" AS ENUM ('INVOICE', 'CREDIT_NOTE');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "QuoteStatus" ADD VALUE 'EXPIRED';
ALTER TYPE "QuoteStatus" ADD VALUE 'CONVERTED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ShipmentStatus" ADD VALUE 'IN_TRANSIT';
ALTER TYPE "ShipmentStatus" ADD VALUE 'OUT_FOR_DELIVERY';
ALTER TYPE "ShipmentStatus" ADD VALUE 'EXCEPTION';
ALTER TYPE "ShipmentStatus" ADD VALUE 'RETURNED';

-- AlterTable
ALTER TABLE "media_assets" ADD COLUMN     "storage_key" TEXT;

-- AlterTable
ALTER TABLE "order_items" ALTER COLUMN "product_id" DROP NOT NULL,
ALTER COLUMN "pricing_version_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "quote_id" UUID;

-- CreateTable
CREATE TABLE "shipment_events" (
    "id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "status" "ShipmentStatus" NOT NULL,
    "note" TEXT,
    "actor_id" UUID,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "artwork_versions" (
    "id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "slot_key" TEXT NOT NULL,
    "slot_label" TEXT NOT NULL,
    "version" INTEGER,
    "status" "ArtworkStatus" NOT NULL DEFAULT 'UPLOADING',
    "file_name" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT,
    "detected_type" TEXT,
    "checks" JSONB NOT NULL DEFAULT '{}',
    "scan_status" TEXT NOT NULL DEFAULT 'NOT_SCANNED',
    "uploaded_by_kind" TEXT NOT NULL,
    "uploaded_by_id" UUID,
    "note" TEXT,
    "submitted_at" TIMESTAMP(3),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "reason_codes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "review_message" TEXT,
    "opened_in_editor" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "artwork_links" (
    "id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "created_by_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" UUID NOT NULL,
    "type" "InvoiceType" NOT NULL,
    "number" TEXT NOT NULL,
    "financial_year" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "original_id" UUID,
    "refund_id" UUID,
    "reason" TEXT,
    "seller" JSONB NOT NULL,
    "buyer" JSONB NOT NULL,
    "place_of_supply" TEXT NOT NULL,
    "intra_state" BOOLEAN NOT NULL,
    "lines" JSONB NOT NULL,
    "taxable_total" DECIMAL(12,2) NOT NULL,
    "cgst" DECIMAL(12,2) NOT NULL,
    "sgst" DECIMAL(12,2) NOT NULL,
    "igst" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "issued_by_id" UUID NOT NULL,
    "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_templates" (
    "tag" TEXT NOT NULL,
    "subject" TEXT,
    "message" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_templates_pkey" PRIMARY KEY ("tag")
);

-- CreateIndex
CREATE INDEX "shipment_events_shipment_id_at_idx" ON "shipment_events"("shipment_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "artwork_versions_storage_key_key" ON "artwork_versions"("storage_key");

-- CreateIndex
CREATE INDEX "artwork_versions_status_submitted_at_idx" ON "artwork_versions"("status", "submitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "artwork_versions_order_item_id_slot_key_version_key" ON "artwork_versions"("order_item_id", "slot_key", "version");

-- CreateIndex
CREATE UNIQUE INDEX "artwork_links_token_hash_key" ON "artwork_links"("token_hash");

-- CreateIndex
CREATE INDEX "artwork_links_order_id_idx" ON "artwork_links"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_number_key" ON "invoices"("number");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_refund_id_key" ON "invoices"("refund_id");

-- CreateIndex
CREATE INDEX "invoices_order_id_idx" ON "invoices"("order_id");

-- CreateIndex
CREATE INDEX "invoices_issued_at_idx" ON "invoices"("issued_at");

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_key_key" ON "media_assets"("storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "orders_quote_id_key" ON "orders"("quote_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_quote_id_fkey" FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_shipment_id_fkey" FOREIGN KEY ("shipment_id") REFERENCES "shipments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artwork_versions" ADD CONSTRAINT "artwork_versions_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artwork_links" ADD CONSTRAINT "artwork_links_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_original_id_fkey" FOREIGN KEY ("original_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Issued invoices and credit notes can't be changed or deleted; a mistake is corrected with a credit note.
CREATE FUNCTION forbid_invoice_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Issued invoices cannot be changed or deleted (%)', OLD.number;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON "invoices"
  FOR EACH ROW EXECUTE FUNCTION forbid_invoice_change();

ALTER TABLE "invoices" ADD CONSTRAINT "invoices_type_links" CHECK (
  ("type" = 'INVOICE' AND "original_id" IS NULL AND "refund_id" IS NULL)
  OR ("type" = 'CREDIT_NOTE' AND "original_id" IS NOT NULL)
);
-- One tax invoice per order.
CREATE UNIQUE INDEX "invoices_one_per_order" ON "invoices"("order_id") WHERE "type" = 'INVOICE';

-- New permission for the roles that already look after invoices (Owner holds every permission).
UPDATE "staff_roles" SET "permissions" = array_append("permissions", 'invoices.issue')
  WHERE "key" IN ('owner', 'admin', 'finance') AND NOT ('invoices.issue' = ANY("permissions"));
