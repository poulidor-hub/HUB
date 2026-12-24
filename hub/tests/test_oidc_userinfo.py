# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

import pytest
from datetime import timedelta

from httpx import AsyncClient
from sqlalchemy import select

from app.auth import get_password_hash
from app.config import get_settings
from app.models import AppUsageSegment, OAuthClient, utcnow
from app.oidc_helpers import create_access_token_jwt
from app.routes.audit import start_session
from app.usage_tracking import touch_app_presence


class TestUserInfo:

    @pytest.mark.asyncio
    async def test_userinfo_returns_claims(
        self, client: AsyncClient, test_user
    ):
        settings = get_settings()
        access_token = create_access_token_jwt(
            sub=test_user.username,
            client_id="vikunja",
            scope="openid profile email",
            settings=settings,
        )
        response = await client.get(
            "/api/oidc/userinfo",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        assert response.status_code == 200
        data = response.json()
        assert data["sub"] == test_user.username
        assert data["preferred_username"] == test_user.username
        assert data["name"] == test_user.username
        assert data["email"] == f"{test_user.username}@hub.internal"
        assert data["email_verified"] is True

    @pytest.mark.asyncio
    async def test_userinfo_without_token_returns_401(self, client: AsyncClient):
        response = await client.get("/api/oidc/userinfo")
        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_userinfo_invalid_token_returns_401(self, client: AsyncClient):
        response = await client.get(
            "/api/oidc/userinfo",
            headers={"Authorization": "Bearer invalid-token"},
        )
        assert response.status_code == 401

    @pytest.mark.asyncio
    async def test_userinfo_filtered_by_scope(
        self, client: AsyncClient, test_user
    ):
        settings = get_settings()
        # Scope sans "email" : claim email ne doit pas être retourné
        access_token = create_access_token_jwt(
            sub=test_user.username,
            client_id="vikunja",
            scope="openid profile",
            settings=settings,
        )
        response = await client.get(
            "/api/oidc/userinfo",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        assert response.status_code == 200
        data = response.json()
        assert "email" not in data
        assert data["sub"] == test_user.username
        assert "preferred_username" in data

    @pytest.mark.asyncio
    async def test_userinfo_touches_last_seen(self, client, async_session, test_user, test_app):
        session = await start_session(async_session, test_user.id)
        await touch_app_presence(async_session, session, test_app.slug)
        seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
        seg.last_seen_at = utcnow() - timedelta(minutes=30)
        async_session.add(OAuthClient(
            client_id="nextcloud", client_secret_hash=get_password_hash("nxt-secret"),
            name="Nextcloud", redirect_uris=["https://cloud.example.com/cb"], app_id=test_app.id))
        await async_session.commit()
        access_token = create_access_token_jwt(sub=test_user.username, client_id="nextcloud",
                                               scope="openid profile email", settings=get_settings())
        response = await client.get("/api/oidc/userinfo",
                                    headers={"Authorization": f"Bearer {access_token}"})
        assert response.status_code == 200
        assert (utcnow() - (await async_session.get(AppUsageSegment, seg.id)).last_seen_at).total_seconds() < 5
