"""
Noest carrier proxy.
Fetches store API credentials from DB, proxies requests to Noest REST API.
"""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, BackgroundTasks
from sqlalchemy.orm import Session

from app.api import deps
from app.db.session import get_db
from app.models.delivery_partner import DeliveryPartner
from app.models.order import Order
from app.core.encryption import decrypt_dict

logger = logging.getLogger("carriers.noest")
router = APIRouter()

PROD_BASE = "https://app.noest-dz.com"
TIMEOUT   = 15.0


# ─── helpers ─────────────────────────────────────────────────────────────────

def _get_partner(db: Session, store_id: Optional[str] = None, allow_any_store: bool = False) -> DeliveryPartner:
    from app.core.tenant import tenant_store_id
    tenant_store_id.set("SUPER_ADMIN_MODE")
    db.info["skip_tenant_isolation"] = True

    has_specific_store = bool(store_id and store_id not in ("ALL", "undefined", "null"))
    partner = None
    if has_specific_store:
        partner = (
            db.query(DeliveryPartner)
            .filter(
                DeliveryPartner.store_id == store_id,
                DeliveryPartner.carrier_id == "noest",
                DeliveryPartner.is_active == True,
            )
            .first()
        )
    elif allow_any_store:
        partner = (
            db.query(DeliveryPartner)
            .filter(
                DeliveryPartner.carrier_id == "noest",
                DeliveryPartner.is_active == True,
            )
            .first()
        )
    if not partner:
        raise HTTPException(404, "Noest non configuré pour cette boutique")
    return partner


def format_noest_error_detail(r: httpx.Response) -> tuple[int, str]:
    """Map Noest HTTP/WAF HTML responses to actionable French error messages."""
    body_txt = r.text or ""
    is_html = "<html" in body_txt.lower()
    if r.status_code == 403:
        return 403, (
            "Noest a refusé la requête (403 Forbidden) — c'est un blocage côté Noest "
            "(pare-feu ou token API invalide/expiré), pas un problème de la commande. "
            "Réessayez dans quelques minutes ; si ça persiste, vérifiez le token Noest "
            "dans Transporteurs ou contactez le support Noest."
        )
    if r.status_code in (500, 502, 503, 504):
        return r.status_code, (
            f"Le serveur Noest est momentanément indisponible ({r.status_code}). "
            "Réessayez dans quelques minutes."
        )
    if is_html:
        return r.status_code, f"Noest a renvoyé une page d'erreur ({r.status_code}). Réessayez plus tard."
    try:
        j = r.json()
        if isinstance(j, dict):
            msg = j.get("message") or j.get("errors")
            if msg:
                return r.status_code, f"Erreur Noest: {msg}"
    except Exception:
        pass
    return r.status_code, f"Erreur Noest: {body_txt[:300]}"


async def _fetch_live_noest_stage(
    client: Optional[httpx.AsyncClient],
    base: str,
    token: str,
    tracking: str,
) -> tuple[Optional[str], Optional[str]]:
    """Query Noest live tracking API for a single tracking number's latest stage."""
    if client is None or getattr(client, "is_closed", False):
        async with httpx.AsyncClient(timeout=TIMEOUT) as new_client:
            return await _fetch_live_noest_stage(new_client, base, token, tracking)
    try:
        r = await client.post(
            f"{base}/api/public/get/trackings/info",
            headers=_headers(token),
            json={"trackings": [tracking]},
        )
        if r.status_code != 200:
            return None, None
        data = r.json()
        parcel = data.get(tracking) if isinstance(data, dict) else None
        if not isinstance(parcel, dict):
            return None, None
        activity = parcel.get("activity") or []
        if not activity:
            return None, None
        last_ev = activity[-1] or {}
        key = (last_ev.get("event_key") or "").strip().lower() or None
        label = (last_ev.get("event") or "").strip() or None
        return key, label
    except Exception as exc:
        logger.debug("Live stage lookup failed for %s: %s", tracking, exc)
        return None, None


async def validate_noest_parcel(
    client: Optional[httpx.AsyncClient],
    base: str,
    token: str,
    guid: str,
    tracking: str,
) -> tuple[bool, str, str, int, str]:
    """
    Validate a newly created or upload-staged Noest parcel via /api/public/valid/order.
    Noest leaves /create/order parcels in unvalidated 'upload' draft state until validated.
    Returns (validated, stage_key, stage_label, err_status, err_message).
    """
    if client is None or getattr(client, "is_closed", False):
        async with httpx.AsyncClient(timeout=TIMEOUT) as new_client:
            return await validate_noest_parcel(new_client, base, token, guid, tracking)

    payload = {"user_guid": guid, "tracking": tracking}
    last_status = 502
    last_msg = "Erreur de validation Noest"

    for attempt in range(2):
        try:
            r = await client.post(
                f"{base}/api/public/valid/order",
                headers=_headers(token),
                json=payload,
            )
        except httpx.TimeoutException:
            last_status, last_msg = 504, "Noest API timeout lors de la validation du colis"
            if attempt == 0:
                await asyncio.sleep(0.35)
                continue
            break
        except httpx.RequestError as exc:
            last_status, last_msg = 502, f"Erreur réseau Noest lors de la validation : {exc}"
            if attempt == 0:
                await asyncio.sleep(0.35)
                continue
            break

        if r.status_code in (500, 502, 503, 504) and attempt == 0:
            last_status, last_msg = format_noest_error_detail(r)
            await asyncio.sleep(0.35)
            continue

        if r.status_code not in (200, 201):
            last_status, last_msg = format_noest_error_detail(r)
            break

        try:
            res_v = r.json() if r.content else {}
        except Exception:
            res_v = {}

        if isinstance(res_v, dict) and res_v.get("success") is not False:
            return True, "customer_validation", "Validé", 200, ""

        last_status = 400
        err_val = (res_v.get("message") or res_v.get("errors") or "Validation refusée par Noest") if isinstance(res_v, dict) else "Validation refusée par Noest"
        last_msg = f"Erreur Noest: {err_val}"
        break

    # Before declaring failure, check live tracking stage once: if Noest already
    # moved it past 'upload' (e.g. concurrent manual or earlier validation), succeed cleanly.
    live_key, live_label = await _fetch_live_noest_stage(client, base, token, tracking)
    if live_key and live_key != "upload":
        return True, live_key, (live_label or "Validé"), 200, ""

    return False, "upload", "Uploadé sur le système", last_status, last_msg


async def cancel_noest_draft(
    client: Optional[httpx.AsyncClient],
    base: str,
    token: str,
    guid: str,
    tracking: str,
) -> bool:
    """Best-effort deletion of an unvalidated draft parcel when valid/order fails."""
    if client is None or getattr(client, "is_closed", False):
        async with httpx.AsyncClient(timeout=TIMEOUT) as new_client:
            return await cancel_noest_draft(new_client, base, token, guid, tracking)

    try:
        r = await client.post(
            f"{base}/api/public/delete/order",
            headers=_headers(token),
            json={"user_guid": guid, "tracking": tracking},
        )
        if r.status_code not in (200, 201):
            return False
        data = r.json() if r.content else {}
        return not (isinstance(data, dict) and data.get("success") is False)
    except Exception as exc:
        logger.warning("Failed to cancel unvalidated Noest draft %s: %s", tracking, exc)
        return False


def _creds(partner: DeliveryPartner) -> tuple[str, str, str]:
    """Returns (api_token, guid, base_url)."""
    try:
        cfg = decrypt_dict(partner.api_config_encrypted or "")
    except Exception:
        cfg = {}
    token = cfg.get("api_token") or cfg.get("token") or ""
    guid  = cfg.get("guid") or cfg.get("user_guid") or ""
    if not token:
        raise HTTPException(400, "Clé API Noest manquante — configurez le transporteur")
    base = PROD_BASE
    return token, guid, base


def _headers(token: str) -> dict:
    return {
        "Authorization": f"Bearer {token}",
        "Content-Type":  "application/json",
        "Accept":        "application/json",
    }


# ─── GET /api/noest/stats ───────────────────────────────────────────────────

@router.get("/stats")
async def get_noest_stats(
    store_id: Optional[str] = Query(None),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    product_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: Any = Depends(deps.get_current_active_user),
) -> Any:
    """Return real-time Noest tracking stats & active count for a store."""
    from datetime import datetime, timezone
    from app.models.order import Order, OrderItem
    from app.core.dates import parse_local_date_filter
    from app.core.tenant import tenant_store_id
    from sqlalchemy.orm import joinedload
    from sqlalchemy import and_

    tenant_store_id.set("SUPER_ADMIN_MODE")
    db.info["skip_tenant_isolation"] = True

    filters = [
        Order.tracking_number.isnot(None),
        Order.tracking_number != "",
        Order.is_deleted == False,
    ]
    if store_id and store_id not in ("ALL", "undefined", "null"):
        filters.append(Order.store_id == store_id)

    q = db.query(Order).filter(and_(*filters))

    if start_date:
        try:
            q = q.filter(Order.created_at >= parse_local_date_filter(start_date))
        except ValueError:
            pass
    if end_date:
        try:
            q = q.filter(Order.created_at <= parse_local_date_filter(end_date))
        except ValueError:
            pass
    if product_id:
        q = q.filter(
            db.query(OrderItem.id)
            .filter(OrderItem.order_id == Order.id, OrderItem.product_id == product_id)
            .exists()
        )

    orders = q.options(joinedload(Order.items)).order_by(Order.created_at.desc()).all()

    total_tracked = len(orders)
    shipped = sum(1 for o in orders if str(o.status) == "SHIPPED")
    out_for_delivery = sum(1 for o in orders if str(o.status) == "SHIPPED" and (o.carrier_stage in ("fdr_activated", "en livraison") or "livraison" in str(o.carrier_stage_label or "").lower()))
    delivered = sum(1 for o in orders if str(o.status) == "DELIVERED")
    returned = sum(1 for o in orders if str(o.status) == "RETURNED")

    orders_data = [
        {
            "id": o.id,
            "order_number": o.order_number,
            "store_sequence_number": o.store_sequence_number,
            "customer_name": o.customer_name,
            "customer_phone": o.customer_phone,
            "customer_wilaya": o.customer_wilaya,
            "customer_commune": o.customer_commune,
            "tracking_number": o.tracking_number,
            "status": str(o.status),
            "carrier_stage": o.carrier_stage,
            "carrier_stage_label": o.carrier_stage_label or (
                "En Livraison" if (o.carrier_stage in ("fdr_activated", "en livraison") or "livraison" in str(o.carrier_stage_label or "").lower())
                else "Livré" if str(o.status) == "DELIVERED"
                else "Retourné" if str(o.status) == "RETURNED"
                else "En Transit"
            ),
            "total": o.total,
            "created_at": o.created_at.isoformat() if o.created_at else None,
            "updated_at": o.updated_at.isoformat() if o.updated_at else None,
            "items": [
                {
                    "id": item.id,
                    "product_id": item.product_id,
                    "product_name": item.product_name,
                    "quantity": item.quantity,
                    "unit_price": item.unit_price,
                }
                for item in (o.items or [])
            ],
        }
        for o in orders
    ]

    return {
        "success": True,
        "total_tracked": total_tracked,
        "shipped": shipped,
        "out_for_delivery": out_for_delivery,
        "delivered": delivered,
        "returned": returned,
        "sync_status": "ONLINE",
        "last_sync": datetime.now(timezone.utc).isoformat(),
        "orders": orders_data,
    }


# ─── GET /api/noest/track/{tracking_number} ──────────────────────────────────

@router.get("/track/{tracking_number}")
async def track_parcel(
    tracking_number: str,
    store_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
) -> Any:
    from app.core.tenant import tenant_store_id
    tenant_store_id.set("SUPER_ADMIN_MODE")
    db.info["skip_tenant_isolation"] = True

    if not store_id or store_id in ("ALL", "undefined", "null"):
        order = db.query(Order).filter(Order.tracking_number == tracking_number, Order.is_deleted == False).first()
        if order:
            store_id = str(order.store_id)
    if not store_id:
        partner = db.query(DeliveryPartner).filter(DeliveryPartner.carrier_id == "noest", DeliveryPartner.is_active == True).first()
        if partner:
            store_id = str(partner.store_id)
    partner = _get_partner(db, store_id, allow_any_store=(not store_id or store_id in ("ALL", "undefined", "null")))
    token, _guid, base = _creds(partner)

    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        try:
            r = await client.post(
                f"{base}/api/public/get/trackings/info",
                headers=_headers(token),
                json={"trackings": [tracking_number]},
            )
        except httpx.TimeoutException:
            raise HTTPException(504, "Noest API timeout")
        except httpx.RequestError as e:
            raise HTTPException(502, f"Erreur réseau Noest: {e}")

    if r.status_code == 404:
        raise HTTPException(404, "Numéro de suivi introuvable sur Noest")
    if r.status_code != 200:
        raise HTTPException(r.status_code, f"Noest API error: {r.text[:200]}")

    data = r.json()
    # Response: { "TRK...": { "OrderInfo": {...}, "activity": [...] } }
    parcel = data.get(tracking_number) or (list(data.values())[0] if data else {})
    return _normalize_tracking(parcel if isinstance(parcel, dict) else {})


def _normalize_tracking(data: dict) -> dict:  # type: ignore[override]
    info = data.get("OrderInfo") or {}
    activity = data.get("activity") or []

    status_raw = (info.get("statut") or info.get("status") or "").lower()
    STATUS_MAP = {
        "livré": "DELIVERED", "livre": "DELIVERED", "delivered": "DELIVERED",
        "en livraison": "OUT_FOR_DELIVERY", "fdr_activated": "OUT_FOR_DELIVERY",
        "en route": "IN_TRANSIT", "in_transit": "IN_TRANSIT",
        "retourné": "RETURNED", "retourne": "RETURNED", "returned": "RETURNED",
        "collecté": "PICKED_UP", "collected": "PICKED_UP",
        "annulé": "FAILED", "cancelled": "FAILED",
    }
    # Derive status from last activity event_key if not in OrderInfo
    if not status_raw and activity:
        last_key = (activity[-1].get("event_key") or activity[-1].get("event") or "").lower()
        status_raw = last_key

    status = STATUS_MAP.get(status_raw, "PENDING")

    events = [
        {
            "label":    ev.get("event") or "—",
            "status":   ev.get("event_key") or "",
            "location": "",
            "date":     (ev.get("date") or "")[:10],
            "time":     (ev.get("date") or "")[11:16],
        }
        for ev in activity
    ]

    wilaya_id = info.get("wilaya_id")
    return {
        "tracking_number": info.get("tracking") or "",
        "status":          status,
        "last_location":   info.get("commune") or (f"Wilaya {wilaya_id}" if wilaya_id else "—"),
        "last_event":      activity[-1].get("event") if activity else status,
        "recipient_name":  info.get("client") or data.get("recipientName") or "",
        "recipient_phone": info.get("phone") or "",
        "destination":     info.get("adresse") or "",
        "wilaya":          str(wilaya_id) if wilaya_id else "",
        "events":          events,
        "carrier":         "Noest",
    }


# ─── GET /api/noest/stations — Fetch Noest Stations ──────────────────────────────

@router.get("/stations")
async def get_stations(
    store_id: str = Query(...),
    wilaya_id: int = Query(None),
    db: Session = Depends(get_db),
    current_user: Any = Depends(deps.get_current_active_user),
) -> Any:
    """Fetch the list of Noest relay stations directly from their API."""
    partner = _get_partner(db, store_id, allow_any_store=True)
    token, guid, base = _creds(partner)
    
    url = f"{base}/api/public/get/stations"
    if wilaya_id:
        url += f"?wilaya_id={wilaya_id}"
        
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        r = await client.get(url, headers=_headers(token))
        if r.status_code != 200:
            raise HTTPException(r.status_code, f"Erreur Noest: Impossible de récupérer les stations. {r.text[:200]}")
        return r.json()


# ─── POST /api/noest/parcels — Create shipment ───────────────────────────────

@router.post("/parcels")
async def create_parcel(
    payload: dict,
    store_id: str = Query(...),
    db: Session = Depends(get_db),
    current_user: Any = Depends(deps.get_current_active_user),
) -> Any:
    partner = _get_partner(db, store_id, allow_any_store=False)
    token, guid, base = _creds(partner)

    order_id = payload.get("order_id")
    order: Optional[Order] = None
    if order_id:
        order = (
            db.query(Order)
            .filter(
                Order.id == order_id,
                Order.store_id == partner.store_id,
                Order.is_deleted == False,
            )
            .first()
        )
        if not order:
            raise HTTPException(404, "Commande introuvable pour cette boutique")

    ref = payload.get("reference") or (order.order_number if order else str(uuid.uuid4())[:8])

    from app.services.noest_mapping import find_best_commune_match, map_wilaya_name_to_id

    customer_commune_raw = payload.get("commune") or (order.customer_commune if order else "")
    customer_wilaya_raw = payload.get("wilaya_id") or (order.customer_wilaya if order else None)

    if isinstance(customer_wilaya_raw, str) and not customer_wilaya_raw.isdigit():
        wilaya_id_val = map_wilaya_name_to_id(customer_wilaya_raw)
    elif customer_wilaya_raw:
        wilaya_id_val = int(customer_wilaya_raw)
    else:
        wilaya_id_val = 16

    best_commune = await find_best_commune_match(db, store_id, wilaya_id_val, customer_commune_raw)
    if not best_commune:
        best_commune = customer_commune_raw or "Chef-lieu"

    body: dict = {
        "user_guid":  guid,
        "reference":  ref,
        "client":     payload.get("recipient_name") or (order.customer_name if order else ""),
        "phone":      payload.get("phone") or (order.customer_phone if order else ""),
        "adresse":    payload.get("address") or (order.customer_address if order else ""),
        "wilaya_id":  wilaya_id_val,
        "commune":    best_commune,
        "montant":    payload.get("price") or (order.total if order else 0),
        "produit":    payload.get("product_list") or "Colis e-commerce",
        "remarque":   order.notes if order and order.notes else "",
        "type_id":    payload.get("type_id", 1),
        "stop_desk":  1 if payload.get("is_stopdesk") else 0,
        "poids":      payload.get("weight", 0),
        "can_open":   payload.get("can_open", 0),
    }
    
    # Extract station_code if stop_desk is active
    if body["stop_desk"]:
        import re
        station_code = payload.get("station_code")
        if not station_code and order:
            match = re.search(r"Bureau Noest\s+([A-Za-z0-9_\-]+)", order.customer_address or "", re.IGNORECASE)
            if match:
                station_code = match.group(1)
        
        if not station_code:
            raise HTTPException(
                status_code=400,
                detail="Le bureau Noest sélectionné est invalide ou n'a pas été trouvé dans l'adresse. Veuillez modifier la commande pour choisir un bureau relais Noest valide."
            )
        body["station_code"] = station_code.lstrip("0") if isinstance(station_code, str) else station_code

    # Remove None values
    body = {k: v for k, v in body.items() if v is not None}

    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        try:
            r = await client.post(
                f"{base}/api/public/create/order",
                headers=_headers(token),
                json=body,
            )
            
            # Check if we got validation errors (commune or station_code)
            res_temp = {}
            try:
                res_temp = r.json()
            except Exception:
                pass

            err_str = ""
            if r.status_code == 422:
                err_str = r.text.lower()
            elif r.status_code == 200 and not res_temp.get("success"):
                err_str = str(res_temp.get("message") or res_temp.get("errors") or "").lower()

            is_commune_err = "commune" in err_str
            is_station_err = "station" in err_str or "valide" in err_str

            # Retry with lowercase station_code if invalid
            if is_station_err and body.get("stop_desk") and isinstance(body.get("station_code"), str):
                orig_code = body["station_code"]
                body["station_code"] = orig_code.lower() if orig_code.isupper() else orig_code.upper()
                r = await client.post(
                    f"{base}/api/public/create/order",
                    headers=_headers(token),
                    json=body,
                )
                try:
                    res_temp = r.json()
                except Exception:
                    pass
                err_str = ""
                if r.status_code == 422:
                    err_str = r.text.lower()
                elif r.status_code == 200 and not res_temp.get("success"):
                    err_str = str(res_temp.get("message") or res_temp.get("errors") or "").lower()
                
                is_commune_err = "commune" in err_str
                is_station_err = "station" in err_str or "valide" in err_str
                
                # If STILL failing due to station, raise explicit error right away
                if is_station_err and (r.status_code == 422 or (r.status_code == 200 and not res_temp.get("success"))):
                    raise HTTPException(
                        status_code=400,
                        detail="Le code de bureau Noest sélectionné n'est plus reconnu par Noest. Veuillez modifier la commande pour sélectionner un bureau valide dans la liste."
                    )

            # Retry with fallback if commune is invalid
            if is_commune_err:
                fallback_commune = (order.customer_wilaya if order else None) or "Chef-lieu"
                body["commune"] = fallback_commune
                r = await client.post(
                    f"{base}/api/public/create/order",
                    headers=_headers(token),
                    json=body,
                )
        except httpx.TimeoutException:
            raise HTTPException(504, "Noest API timeout")
        except httpx.RequestError as e:
            raise HTTPException(502, f"Erreur réseau Noest: {e}")

        if r.status_code not in (200, 201):
            err_status, err_msg = format_noest_error_detail(r)
            raise HTTPException(err_status, err_msg)

        result = r.json()
        if not result.get("success"):
            err_msg = result.get("message") or str(result.get("errors") or "Erreur de validation Noest")
            # Ensure station errors are correctly mapped
            if "station" in err_msg.lower():
                err_msg = "Le code de bureau relais (Stop Desk) est invalide chez Noest. Veuillez modifier l'adresse."
            raise HTTPException(400, f"Erreur Noest: {err_msg}")

        tracking_number = result.get("tracking") or ""
        if not tracking_number:
            raise HTTPException(502, "Noest n'a retourné aucun numéro de suivi.")

        validated, stage_key, stage_label, val_status, val_msg = await validate_noest_parcel(
            client, base, token, guid, tracking_number
        )
        if not validated:
            cancelled = await cancel_noest_draft(client, base, token, guid, tracking_number)
            if cancelled:
                raise HTTPException(
                    val_status,
                    f"Noest a créé le brouillon mais refusé la validation (brouillon annulé) : {val_msg}",
                )
            if order:
                from app.services.order_service import _log_event
                order.tracking_number = tracking_number
                order.carrier_stage = "upload"
                order.carrier_stage_label = "Uploadé sur le système (non validé)"
                _log_event(
                    db,
                    order_id=order.id,
                    actor_id=current_user.id,
                    actor_role=getattr(current_user, "role", None),
                    from_status=order.status,
                    to_status=order.status,
                    note=f"Brouillon Noest {tracking_number} créé mais validation échouée ({val_msg}).",
                )
                db.commit()
            raise HTTPException(
                val_status,
                f"Colis {tracking_number} uploadé chez Noest mais NON validé : {val_msg}.",
            )

    if order and tracking_number:
        # Same invariant as the main dispatch endpoint: a carrier parcel and
        # an internal driver can never both be active on the same order.
        if order.livreur_id:
            from app.models.events import OrderEvent as _OE
            import uuid as _uuid3
            db.add(_OE(id=str(_uuid3.uuid4()), order_id=order.id, actor_id=current_user.id,
                       from_status=order.status, to_status=order.status,
                       note=f"Switch livreur interne -> transporteur (Noest) : nouveau tracking {tracking_number}."))
            order.livreur_id = None
        order.tracking_number = tracking_number
        order.carrier_stage = stage_key
        order.carrier_stage_label = stage_label
        if order.status not in ("SHIPPED", "DELIVERED"):
            # Direct status write (this endpoint bypasses order_service's
            # state machine on purpose — carrier dispatch isn't a normal
            # admin status edit), but the OrderEvent log entry it would
            # have produced was missing entirely. Every downstream consumer
            # of the SHIPPED→DELIVERED gap (analytics' "Délai Moyen de
            # Livraison", the order's own traceability timeline) reads that
            # timestamp — without it, Noest-shipped orders had no way to
            # ever contribute a real delivery-time sample.
            from app.services.order_service import _log_event
            _log_event(
                db,
                order_id=order.id,
                actor_id=current_user.id,
                actor_role=getattr(current_user, "role", None),
                from_status=order.status,
                to_status="SHIPPED",
                note=f"Colis Noest créé et validé — suivi {tracking_number}.",
            )
            order.status = "SHIPPED"
        db.commit()

    return {
        "success": True,
        "tracking_number": tracking_number,
        "carrier_stage": stage_key,
        "carrier_stage_label": stage_label,
        "data": result,
    }


def push_remarque_update(db: Session, order: Order) -> bool:
    """
    Best-effort sync: push the order's current note to Noest as the parcel's
    "remarque" AFTER it already has a tracking number.

    create_parcel() above only sends the note ONCE, at the moment the parcel
    is created. If a confirmatrice adds or edits her note afterwards — the
    common case, since notes are usually refined during the confirmation call
    which can happen after the label already exists — that edit never reached
    Noest: there was no update call at all, so the courier only ever saw
    whatever note existed at creation time (often none). Called from
    order_service.update_order() whenever notes change on an order that
    already has a tracking_number.

    Deliberately swallows every failure (missing/misconfigured Noest partner,
    network error, non-success API response) and returns False rather than
    raising — saving the confirmatrice's note must never fail because of a
    carrier-side sync issue.
    """
    if not order.tracking_number:
        return False
    partner = (
        db.query(DeliveryPartner)
        .filter(
            DeliveryPartner.store_id == order.store_id,
            DeliveryPartner.carrier_id == "noest",
            DeliveryPartner.is_active == True,
        )
        .first()
    )
    if not partner:
        return False
    try:
        token, guid, base = _creds(partner)
    except HTTPException:
        return False

    try:
        with httpx.Client(timeout=TIMEOUT) as client:
            r = client.post(
                f"{base}/api/public/update/order",
                headers=_headers(token),
                json={
                    "user_guid": guid,
                    "tracking": order.tracking_number,
                    "remarque": order.notes or "",
                },
            )
        if r.status_code not in (200, 201):
            logger.warning(
                "Noest remarque update HTTP %s for tracking %s: %s",
                r.status_code, order.tracking_number, r.text[:200],
            )
            return False
        data = r.json() if r.content else {}
        if data and not data.get("success", True):
            logger.warning(
                "Noest remarque update rejected for tracking %s: %s",
                order.tracking_number, data.get("message") or data,
            )
            return False
        return True
    except Exception as exc:
        logger.warning("Noest remarque update failed for tracking %s: %s", order.tracking_number, exc)
        return False


# ─── POST /api/noest/test ─────────────────────────────────────────────────────

@router.post("/test")
async def test_connection(
    body: dict = {},
    store_id: str = Query(...),
    db: Session = Depends(get_db),
) -> Any:
    """Test connection. Accepts credentials directly in body (before saving) or reads from DB."""
    from datetime import datetime

    # Prefer credentials from request body (pre-save test)
    token = body.get("api_token") or body.get("token") or ""
    if not token:
        # Fall back to saved partner
        try:
            partner = _get_partner(db, store_id)
            token, _guid, _base = _creds(partner)
        except HTTPException:
            return {"ok": False, "message": "Aucun transporteur Noest configuré pour cette boutique", "latency_ms": 0}

    t0 = time.monotonic()
    async with httpx.AsyncClient(timeout=10.0) as client:
        try:
            r = await client.get(
                f"{PROD_BASE}/api/public/get/wilayas",
                headers=_headers(token),
            )
            latency_ms = int((time.monotonic() - t0) * 1000)
            ok = r.status_code == 200

            # Update DB record if partner exists
            try:
                partner = _get_partner(db, store_id)
                partner.last_test_ok = ok  # type: ignore[assignment]
                partner.last_test_at = datetime.now()  # type: ignore[assignment]
                db.commit()
            except HTTPException:
                pass

            if ok:
                return {"ok": True, "message": f"Connexion Noest OK ({latency_ms}ms)", "latency_ms": latency_ms}
            return {"ok": False, "message": f"Noest a répondu HTTP {r.status_code} — vérifiez votre api_token", "latency_ms": latency_ms}
        except Exception as e:
            return {"ok": False, "message": f"Impossible de joindre Noest: {e}", "latency_ms": 0}


# ─── POST /api/noest/webhook ──────────────────────────────────────────────────

@router.post("/webhook")
async def webhook(request: Request, db: Session = Depends(get_db)) -> Any:
    """Receives Noest status update webhooks and updates the order."""
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, "Invalid JSON")

    # Uses the SAME canonical NOEST-wording map as the polling sync
    # (app.services.noest_sync._TERMINAL_MAP) — covers every return-related
    # event_key Noest can send (livraison_echoue_recu,
    # colis_retour_transmit_to_partner, etc.), not just the two French
    # keywords this used to hardcode locally. Without this, most real-world
    # return notifications from Noest never matched here and the order only
    # updated on the next 3-minute poll instead of instantly.
    from app.services.noest_sync import _extract_terminal_status

    tracking    = body.get("tracking") or body.get("tracking_id") or body.get("barcode") or body.get("id")
    new_status  = _extract_terminal_status(body)

    if tracking and new_status:
        order = db.query(Order).filter(Order.tracking_number == tracking, Order.is_deleted == False).first()
        if order and order.status != new_status:
            # Route through the order service so COD payment recording,
            # return restock, customer tier, notifications, commissions
            # and salaries follow the exact same business logic as any
            # other status change.
            from app.services.order_service import order_service
            try:
                order_service.update_order(
                    db,
                    order=order,
                    update_data={
                        "status": new_status,
                        "note": f"Statut mis à jour via webhook Noest ({new_status}).",
                    },
                    actor_id=None,
                )
                db.commit()
                logger.info("Webhook Noest: %s → %s", tracking, new_status)
            except Exception as exc:
                db.rollback()
                logger.warning("Webhook Noest: transition refusée pour %s (%s): %s", tracking, new_status, exc)

    return {"received": True}


# ─── POST /api/noest/sync ─────────────────────────────────────────────────────

@router.post("/sync")
async def trigger_noest_sync(
    store_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: Any = Depends(deps.get_current_active_user),
) -> Any:
    """Manually trigger live NOEST carrier sync for a store."""
    from app.services.noest_sync import _sync_partner
    if not store_id:
        partner = db.query(DeliveryPartner).filter(DeliveryPartner.carrier_id == "noest", DeliveryPartner.is_active == True).first()
        if partner:
            store_id = str(partner.store_id)
    partner = _get_partner(db, store_id, allow_any_store=(not store_id or store_id in ("ALL", "undefined", "null")))
    synced_count = await _sync_partner(db, partner)
    return {
        "success": True,
        "message": f"Synchronisation Noest effectuée avec succès ({synced_count} commandes mises à jour) !",
        "syncedCount": synced_count,
    }
