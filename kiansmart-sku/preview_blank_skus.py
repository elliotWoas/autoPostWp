"""Build a read-only SKU proposal report from the Kaban workbook."""

import argparse
import csv
import re
from collections import Counter, defaultdict
from pathlib import Path

from openpyxl import load_workbook

from sync_kiansmart_sku import Shop, apply_changes, normalized_name, read_products, read_settings


COLOR_SUFFIX = re.compile(
    r"\s+[-–—]\s*(?=(?:آبی|ابی|بنفش|بی رنگ|خاکستری|دودی|رزگلد|زرد|سبز|"
    r"سرمه ای|سفید|صورتی|طلایی|طوسی|قرمز|قهوه ای|کرمی|مشکی|نارنجی|"
    r"نقره ای|یشمی|فیروزه ای)(?:\s|$)).+$"
)


def name_key(name):
    return normalized_name(name.translate(str.maketrans("‌يك", " یک"))).casefold()


def family_key(name):
    return COLOR_SUFFIX.sub("", name_key(name))


def load_rows(source):
    workbook = load_workbook(source, read_only=True, data_only=True)
    try:
        data = workbook["پیشنهاد تطبیق"].iter_rows(max_col=10, values_only=True)
        header = next(data)
        if (header[2], header[5], header[7], header[9]) != (
            "نام کالا در کبان", "امتیاز تشابه", "کد تهران (Column B)", "نام کالا در تهران"
        ):
            raise ValueError("Unexpected workbook columns C, F, H or J.")
        rows = []
        for number, cells in enumerate(data, start=2):
            name, score, sku, tehran_name = (cells[index] for index in (2, 5, 7, 9))
            if not all(isinstance(value, str) and value.strip() for value in (name, sku, tehran_name)):
                raise ValueError(f"Excel row {number} is missing a text value in C, H or J.")
            if not isinstance(score, (float, int)) or not 0 <= score <= 1:
                raise ValueError(f"Excel row {number} has an invalid similarity score.")
            if not sku.isascii() or not sku.isdecimal() or sku == "0":
                raise ValueError(f"Excel row {number} has an invalid Tehran code in H.")
            rows.append({
                "excel_row": number, "kaban_name": name, "score": score,
                "tehran_sku": sku, "tehran_name": tehran_name,
            })
        return rows
    finally:
        workbook.close()


def catalog_by_title(shop):
    by_title = defaultdict(list)
    families = Counter()
    seen = set()
    page = 1
    while True:
        batch = shop.request("GET", query={
            "context": "edit", "per_page": 100, "page": page,
            "orderby": "id", "order": "asc", "_fields": "id,name,sku,type,attributes",
        })
        if not isinstance(batch, list):
            raise ValueError(f"Unexpected catalog response on page {page}.")
        for product in batch:
            if product["id"] in seen:
                raise ValueError("Repeated product in the paginated catalog.")
            seen.add(product["id"])
            by_title[name_key(product["name"])].append(product)
            families[family_key(product["name"])] += 1
        if len(batch) < 100:
            return by_title, families
        page += 1


def has_color_options(product):
    color_names = {"color", "colour", "pa_color", "pa_colour", "رنگ", "رنگ بندی", "رنگبندی"}
    return any(
        len(set(attribute.get("options", []))) > 1
        and name_key(attribute.get("name", "")) in color_names
        for attribute in product.get("attributes", [])
    )


def build_report(rows, products, live_families, owners):
    workbook_families = Counter(family_key(row["kaban_name"]) for row in rows)
    sku_frequency = Counter(row["tehran_sku"] for row in rows)
    for row in rows:
        title = row["kaban_name"]
        sku = row["tehran_sku"]
        matches = products[name_key(title)]
        product = matches[0] if len(matches) == 1 else {}
        actual_sku = product.get("sku")
        conflicting_ids = owners[sku] - {product.get("id")}
        flags = []
        if row["score"] <= 0.60:
            flags.append("score_at_or_below_60")
        if workbook_families[family_key(title)] > 1 or COLOR_SUFFIX.search(name_key(title)):
            flags.append("repeated_title_or_color")
        if sku_frequency[sku] > 1:
            flags.append("repeated_tehran_sku")
        if not matches:
            flags.append("no_exact_live_title")
        elif len(matches) > 1:
            flags.append("ambiguous_live_title")
        elif product["type"] != "simple" or has_color_options(product) or live_families[family_key(title)] > 1:
            flags.append("live_variations_or_color_family")
        if product and actual_sku != "":
            flags.append("already_set" if actual_sku == sku else "live_sku_not_empty")
        if conflicting_ids:
            flags.append("tehran_sku_in_use")
        if not flags and name_key(title) != name_key(row["tehran_name"].removeprefix(f"{sku}-")):
            flags.append("compare_tehran_title")

        yield {
            **row,
            "similarity_percent": f'{row["score"]:.2%}',
            "live_product_id": product.get("id", ""),
            "live_sku": actual_sku,
            "live_type": product.get("type", ""),
            "conflicting_ids": " ".join(map(str, sorted(conflicting_ids))),
            "status": flags[0] if flags else "exact_match_candidate",
            "notes": " | ".join(flags),
        }


def selected_changes(report, shortlist, row_numbers):
    selected = set(row_numbers)
    if len(selected) != len(row_numbers):
        raise ValueError("Specify each Excel row once.")
    by_row = {row["excel_row"]: row for row in report}
    with shortlist.open(encoding="utf-8-sig", newline="") as stream:
        approved = {}
        for row in csv.DictReader(stream):
            number = int(row["excel_row"])
            if number in selected:
                if number in approved:
                    raise ValueError(f"Excel row {number} is repeated in the shortlist.")
                approved[number] = row
    if selected != approved.keys():
        raise ValueError("Every selected row must appear in the shortlist.")

    changes = []
    for number in row_numbers:
        live = by_row.get(number)
        if (
            not live
            or live["notes"] not in {"", "compare_tehran_title", "already_set"}
            or live["live_type"] != "simple"
            or not live["live_product_id"]
            or any(str(live[key]) != approved[number][key] for key in (
                "kaban_name", "score", "tehran_sku", "tehran_name", "live_product_id",
            ))
        ):
            raise ValueError(f"Excel row {number} failed the fresh shortlist checks.")
        changes.append({
            "row": number, "id": live["live_product_id"], "name": live["kaban_name"],
            "old": "", "new": live["tehran_sku"],
        })
    return changes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--env", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--report", type=Path)
    mode.add_argument("--apply-shortlist", type=Path, metavar="CSV")
    parser.add_argument("--rows", nargs="+", type=int, help="Excel row numbers to apply.")
    parser.add_argument("--journal", type=Path, help="New JSONL change journal.")
    config = parser.parse_args()
    if config.apply_shortlist and (not config.rows or not config.journal):
        parser.error("--apply-shortlist requires --rows and --journal")
    rows = load_rows(config.workbook)
    shop = Shop(read_settings(config.env))
    products, live_families = catalog_by_title(shop)
    owners = defaultdict(set)
    for product in read_products(shop, "sku", list(dict.fromkeys(row["tehran_sku"] for row in rows))):
        owners[product["sku"]].add(product["id"])
    report = list(build_report(rows, products, live_families, owners))
    if config.apply_shortlist:
        changes = selected_changes(report, config.apply_shortlist, config.rows)
        apply_changes(shop, changes, config.journal)
        return
    with config.report.open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(report[0]))
        writer.writeheader()
        writer.writerows(report)
    print(dict(Counter(row["status"] for row in report)), flush=True)


if __name__ == "__main__":
    main()
