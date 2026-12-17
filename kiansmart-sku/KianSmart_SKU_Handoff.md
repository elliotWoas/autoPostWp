# KianSmart SKU correction handoff

**Status as of November 14, 2026.** 120 SKUs have been updated and verified on the live KianSmart store, including the five-product pilot. The 13 variable products remain pending.

## Source and scope

Use `C:\Users\keyhan\Downloads\فهرست اصلاح بارکد محصولات.xlsx`, sheet `نتیجه اصلاح بارکد`.

| Column | Role |
| --- | --- |
| A | Select only rows marked `پیشنهاد اصلاح`. |
| D | KianSmart product code. It matched the WooCommerce product ID for all five pilot rows. Validate this mapping for the remaining rows. |
| E | KianSmart product name used to verify the product identity. |
| F | Expected current KianSmart SKU. A blank cell means the live SKU must be checked for an empty value before applying an update. |
| G | Tehran product code to write as the new KianSmart SKU. Read it as text. |

The sheet contains 133 candidates. After the pilot, 51 rows had an existing value in F and 77 had a blank F. The 179 rows marked `یکسان` and two rows marked `بررسی تداخل` are outside the update scope. Column J records that the proposed matches are based on equal titles and that product specifications should be reviewed before applying them.

## Verified pilot updates

| Excel row | WooCommerce product ID | Previous SKU (F) | Verified new SKU (G) |
| ---: | ---: | --- | --- |
| 2 | 1035 | `15029` | `150046` |
| 3 | 1038 | `15030` | `150043` |
| 4 | 1122 | `12032` | `130653` |
| 5 | 1246 | `13019` | `170163` |
| 6 | 1251 | `150213` | `150105` |

For each pilot product, the live `sku` matched F and `global_unique_id` was empty. All five were simple products. The update used `PUT /wp-json/wc/v3/products/{id}` with a body containing only `sku`. Authentication used the existing WordPress Application Password over HTTPS.

## Files and pilot command

- [sync_kiansmart_sku.py](./sync_kiansmart_sku.py) is a standalone Python script that requires `openpyxl`. Its default mode checks the first five eligible rows with a nonempty F. The script reads `WOOCOMMERCE_URL`, `WP_API_USER`, and `WP_API_APP_PASSWORD` from the existing project `.env`.
- [kiansmart_sku_pilot.jsonl](./kiansmart_sku_pilot.jsonl) records each previous SKU, proposed SKU, and verification result. Preserve it as the pilot's change history.

From the folder containing the script, run this read-only command to recheck the pilot. The expected result is five `already set` entries.

```powershell
python .\sync_kiansmart_sku.py "$env:USERPROFILE\Downloads\فهرست اصلاح بارکد محصولات.xlsx" --env "$env:USERPROFILE\Documents\WindowsPowerShell\autoPostWp\.env"
```

## November 14 run

The read-only API preview covered all 133 candidates and confirmed that the five pilot SKUs were still correct. After approval, the script updated the 115 simple products marked `ready`. It saved the previous SKU before each write and confirmed all 115 changes with individual API reads. Of those products, 69 had an empty SKU and 46 had an existing SKU.

- [Pre-update preview](./kiansmart_sku_preview.csv)
- [November 14 change journal](./kiansmart_sku_apply_2026-11-14.jsonl)

Use `--preview-all <new CSV path>` for a fresh read-only report. The `--apply-preview <reviewed CSV> --journal <new JSONL path>` mode accepts only reviewed simple products marked `ready` and compares them against the workbook before rechecking them on the store.

## Remaining work

The 13 rows marked `product_type_review` point to variable parent products. Their names and parent SKUs matched the spreadsheet during the preview. Confirm whether each proposed SKU belongs on the parent or on a specific variation before applying those changes.
