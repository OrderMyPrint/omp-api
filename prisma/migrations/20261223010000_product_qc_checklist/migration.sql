-- Extra quality checks for one product, on top of the standard checklist.
ALTER TABLE "products" ADD COLUMN "qc_checklist" TEXT[] DEFAULT ARRAY[]::TEXT[];
