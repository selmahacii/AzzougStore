"""
The landing page retries POST /orders when the response is lost (network cut,
502/503/504). The first attempt may already have been recorded, so a retry must
land on the same order — even when the abandoned-cart draft it upgraded was
created more than 3 minutes earlier, outside the created_at absorption window.
"""
import os
import sys
import uuid
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient
from app.main import app
from app.core.config import settings
from app.db.session import SessionLocal
from app.models.store import Store
from app.models.product import Product
from app.models.order import Order


def test_retry_after_lost_response_does_not_create_a_second_order():
    suffix = str(uuid.uuid4())[:8]
    db = SessionLocal()
    try:
        store = Store(
            id=str(uuid.uuid4()), name=f"Retry Shop {suffix}", slug=f"retry-shop-{suffix}",
            domain=f"retry-shop-{suffix}.com", template_id="modern", owner_id="SYSTEM_ADMIN",
        )
        db.add(store)
        db.flush()
        product = Product(
            id=str(uuid.uuid4()), store_id=store.id, name=f"Retry Product {suffix}",
            slug=f"retry-product-{suffix}", description="x", price=1000, stock=10,
            category="General", sku=f"SKU-RETRY-{suffix}", is_active=True,
        )
        db.add(product)
        db.commit()
        store_id, product_id = store.id, product.id
    finally:
        db.close()

    client = TestClient(app)
    phone = "055" + str(uuid.uuid4().int)[:7]
    payload = {
        "store_id": store_id,
        "customer_name": "Client Retry",
        "customer_phone": phone,
        "customer_wilaya": "Alger",
        "customer_commune": "Hydra",
        "customer_address": "x",
        "delivery_type": "HOME",
        "items": [{"product_id": product_id, "product_name": "P", "quantity": 1, "unit_price": 1000}],
        "subtotal": 1000,
        "delivery_fee": 0,
        "total": 1000,
        "source": "landing_page",
    }

    draft = client.post(f"{settings.API_V1_STR}/orders/abandoned", json=payload)
    assert draft.status_code == 201, draft.text
    cart_id = draft.json()["id"]

    # The customer took ten minutes to fill in the form.
    db = SessionLocal()
    try:
        old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=10)
        db.query(Order).filter(Order.id == cart_id).update({"created_at": old})
        db.commit()
    finally:
        db.close()

    submit = {**payload, "abandoned_cart_id": cart_id}
    first = client.post(f"{settings.API_V1_STR}/orders/", json=submit)
    retry = client.post(f"{settings.API_V1_STR}/orders/", json=submit)
    assert first.status_code == 201, first.text
    assert retry.status_code == 201, retry.text
    assert retry.json()["id"] == first.json()["id"] == cart_id

    db = SessionLocal()
    try:
        orders = db.query(Order).filter(Order.store_id == store_id).all()
        assert len(orders) == 1
        assert orders[0].status != "ABANDONED"
        assert orders[0].is_duplicate is False or orders[0].is_duplicate is None
    finally:
        db.close()
