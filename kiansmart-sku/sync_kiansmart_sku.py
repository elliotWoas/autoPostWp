"""Preview or apply approved KianSmart SKU changes. Requires openpyxl."""

import argparse
import base64
import csv
import html
import json
import os
import sys
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from openpyxl import load_workbook


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ReviewRequired(ValueError):
    pass


def read_settings(path):
    keys = {"WOOCOMMERCE_URL", "WP_API_USER", "WP_API_APP_PASSWORD"}
    settings = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        key, separator, value = line.partition("=")
        if separator and key.strip() in keys:
            settings[key.strip()] = value.strip().strip("\"'")
    if any(not settings.get(key) for key in keys):
        raise ValueError("Missing WooCommerce URL or WordPress credentials in the env file.")
    return settings


class Shop:
    def __init__(self, settings):
        url = urlsplit(settings["WOOCOMMERCE_URL"])
        if (
            url.scheme != "https"
            or url.netloc not in {"kiansmart.ir", "www.kiansmart.ir"}
            or url.path not in {"", "/"}
            or url.query
            or url.fragment
        ):
            raise ValueError("Expected the KianSmart HTTPS origin.")
        self.base = f"https://{url.netloc}/wp-json/wc/v3/products"
        credentials = f'{settings["WP_API_USER"]}:{settings["WP_API_APP_PASSWORD"]}'
        token = base64.b64encode(credentials.encode()).decode("ascii")
        self.headers = {"Authorization": f"Basic {token}", "Content-Type": "application/json"}
        self.opener = build_opener(NoRedirect())

    def request(self, method, product_id=None, query=None, body=None):
        url = self.base
        if product_id is not None:
            url += f"/{product_id}"
        if query:
            url += "?" + urlencode(query)
        payload = json.dumps(body).encode() if body is not None else None
        request = Request(url, data=payload, headers=self.headers, method=method)
        attempts = 3 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                with self.opener.open(request, timeout=25) as response:
                    return json.load(response)
            except HTTPError as error:
                message = f"{method} returned HTTP {error.code}."
                if error.code not in (429, 500, 502, 503, 504):
                    raise RuntimeError(message) from None
            except (URLError, TimeoutError, OSError):
                message = f"{method} connection failed or timed out."
            if attempt + 1 < attempts:
                time.sleep(2 ** attempt)
        raise RuntimeError(message)

    def product(self, product_id):
        return self.request("GET", product_id, {"context": "edit", "_fields": "id,name,sku,type"})


def load_candidates(path):
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = workbook["نتیجه اصلاح بارکد"]
        rows = sheet.iter_rows(max_col=7, values_only=True)
        header = next(rows)
        if (header[0], header[3], header[5], header[6]) != (
            "وضعیت", "کد کالا کیان", "بارکد فعلی کیان", "کد کالا تهران (بارکد پیشنهادی)"
        ):
            raise ValueError("Unexpected Excel headers in columns A, D, F, or G.")
        candidates = []
        for row, (status, _, _, code, name, old, new) in enumerate(rows, start=2):
            if status != "پیشنهاد اصلاح":
                continue
            old = "" if old is None else old
            if not all(isinstance(value, str) and value.strip() for value in (code, name, new)):
                raise ValueError(f"Row {row}: expected nonempty text identifiers and product name.")
            if not code.isascii() or not code.isdecimal() or int(code) < 1:
                raise ValueError(f"Row {row}: invalid WooCommerce product ID.")
            if not isinstance(old, str) or old == new or old != old.strip() or new != new.strip():
                raise ValueError(f"Row {row}: invalid SKU change.")
            if not new.isascii() or not new.isdecimal() or new == "0":
                raise ValueError(f"Row {row}: expected a positive numeric target SKU stored as text.")
            candidates.append({"row": row, "id": int(code), "name": name, "old": old, "new": new})
    finally:
        workbook.close()
    if not candidates or any(
        len({item[key] for item in candidates}) != len(candidates) for key in ("id", "new")
    ):
        raise ValueError("Expected eligible rows with distinct product IDs and target SKUs.")
    return candidates


def normalized_name(value):
    return " ".join(unicodedata.normalize("NFC", html.unescape(value)).split())


def read_products(shop, key, values):
    products = []
    for start in range(0, len(values), 20):
        batch = shop.request("GET", query={
            "context": "edit",
            key: ",".join(str(value) for value in values[start:start + 20]),
            "per_page": 100,
            "_fields": "id,name,sku,type",
        })
        if not isinstance(batch, list) or len(batch) >= 100:
            raise ValueError(f"Incomplete product lookup by {key}.")
        products.extend(batch)
    return products


def preview_all(shop, candidates, output):
    products = {product["id"]: product for product in read_products(
        shop, "include", [item["id"] for item in candidates]
    )}
    owners = defaultdict(set)
    for product in read_products(shop, "sku", [item["new"] for item in candidates]):
        owners[product["sku"]].add(product["id"])
    counts = Counter()
    with output.open("x", encoding="utf-8-sig", newline="") as report:
        writer = csv.DictWriter(report, fieldnames=[
            "row", "id", "name", "old", "new", "live_name", "live_sku",
            "type", "conflicting_ids", "status",
        ])
        writer.writeheader()
        for item in candidates:
            product = products.get(item["id"], {})
            sku = product.get("sku")
            conflicting_ids = sorted(owners[item["new"]] - {item["id"]})
            if not product:
                status = "product_missing"
            elif product.get("type") != "simple":
                status = "product_type_review"
            elif normalized_name(product.get("name", "")) != normalized_name(item["name"]):
                status = "name_mismatch"
            elif conflicting_ids:
                status = "sku_conflict"
            elif sku == item["new"]:
                status = "already_set" if item["id"] in owners[item["new"]] else "sku_lookup_mismatch"
            elif sku != item["old"]:
                status = "current_sku_mismatch"
            else:
                status = "ready"
            counts[status] += 1
            writer.writerow({
                **item,
                "live_name": product.get("name"),
                "live_sku": sku,
                "type": product.get("type"),
                "conflicting_ids": ",".join(map(str, conflicting_ids)),
                "status": status,
            })
    print(json.dumps(dict(counts), sort_keys=True), flush=True)


def check(shop, item):
    product = shop.product(item["id"])
    label = f'Row {item["row"]}, product {item["id"]}'
    if (
        product.get("id") != item["id"]
        or product.get("type") != item.get("type", "simple")
        or normalized_name(product.get("name", "")) != normalized_name(item["name"])
    ):
        raise ReviewRequired(f"{label}: live product identity does not match the spreadsheet.")
    sku = product.get("sku")
    if sku not in (item["old"], item["new"]):
        raise ReviewRequired(f"{label}: live SKU {sku!r} differs from the spreadsheet.")
    owners = shop.request("GET", query={
        "context": "edit", "sku": item["new"], "_fields": "id,sku",
    })
    if not isinstance(owners, list) or any(
        type(owner.get("id")) is not int or owner.get("sku") != item["new"] for owner in owners
    ):
        raise RuntimeError(f"{label}: unexpected response from the SKU lookup.")
    if any(owner.get("id") != item["id"] for owner in owners):
        raise ReviewRequired(f'{label}: target SKU {item["new"]} is already in use.')
    return sku


def record(journal, item, event):
    entry = {"time": datetime.now(timezone.utc).isoformat(), "event": event, **item}
    journal.write(json.dumps(entry, ensure_ascii=False) + "\n")
    journal.flush()
    os.fsync(journal.fileno())


def approved_candidates(candidates, preview):
    by_row = {str(item["row"]): item for item in candidates}
    selected = []
    seen = set()
    with preview.open(encoding="utf-8-sig", newline="") as report:
        for row in csv.DictReader(report):
            if row["status"] != "ready":
                continue
            item = by_row.get(row["row"])
            if (
                not item
                or item["row"] in seen
                or row["type"] != "simple"
                or row["live_sku"] != item["old"]
                or row["conflicting_ids"]
                or any(row[key] != str(value) for key, value in item.items())
            ):
                raise ValueError(f'Approved row {row["row"]} does not match the workbook and preview.')
            selected.append(item)
            seen.add(item["row"])
    if not selected:
        raise ValueError("No approved rows in the preview.")
    return selected


def apply_changes(shop, items, journal_path):
    counts = Counter()
    with journal_path.open("x", encoding="utf-8") as journal:
        for index, item in enumerate(items, start=1):
            try:
                current = check(shop, item)
            except ReviewRequired as error:
                record(journal, {**item, "reason": str(error)}, "review_required")
                counts["review_required"] += 1
                print(str(error), flush=True)
                continue
            if current == item["new"]:
                record(journal, item, "already_set")
                counts["already_set"] += 1
                continue

            record(journal, item, "before_write")
            try:
                shop.request("PUT", item["id"], query={"_fields": "id,sku"}, body={"sku": item["new"]})
            except (RuntimeError, ValueError) as error:
                record(journal, {**item, "reason": str(error)}, "write_response_error")
            try:
                verified = shop.product(item["id"])
                if verified.get("id") != item["id"] or verified.get("sku") != item["new"]:
                    raise RuntimeError("The verification read returned an unexpected SKU.")
            except (RuntimeError, ValueError) as error:
                record(journal, item, "write_unverified")
                raise RuntimeError(f'Product {item["id"]}: {error} See the journal.') from None
            record(journal, item, "verified")
            counts["verified"] += 1
            print(f'[{index}/{len(items)}] Verified {item["id"]}: {item["new"]}', flush=True)
    print(json.dumps(dict(counts), sort_keys=True), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--env", required=True, type=Path)
    run_mode = parser.add_mutually_exclusive_group()
    run_mode.add_argument("--apply", action="store_true", help="Apply only the original five-row pilot.")
    run_mode.add_argument("--apply-preview", type=Path, metavar="CSV", help="Apply ready rows from the reviewed preview.")
    parser.add_argument("--journal", type=Path, help="New JSONL file for the before/after log.")
    run_mode.add_argument("--preview-all", type=Path, metavar="CSV", help="Write a read-only preview of all candidates.")
    args = parser.parse_args()
    if (args.apply or args.apply_preview) and not args.journal:
        parser.error("Apply modes require --journal")

    candidates = load_candidates(args.workbook)
    shop = Shop(read_settings(args.env))
    if args.preview_all:
        preview_all(shop, candidates, args.preview_all)
        return
    if args.apply_preview:
        apply_changes(shop, approved_candidates(candidates, args.apply_preview), args.journal)
        return
    pilot = [item for item in candidates if item["old"]][:5]
    if len(pilot) != 5:
        raise ValueError("Expected five eligible pilot rows with existing SKUs.")
    for item in pilot:
        current = check(shop, item)
        status = "already set" if current == item["new"] else "ready"
        print(f'{item["id"]}  {item["old"]} -> {item["new"]}  {status}', flush=True)

    if not args.apply:
        print("Preview complete. No changes sent.")
        return

    apply_changes(shop, pilot, args.journal)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        sys.exit(str(error))
