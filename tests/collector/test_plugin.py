from __future__ import annotations
import _isolation  # noqa: F401  (must precede collector imports)

import fcntl
import json
import os
import sqlite3
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from sherlock_collector.config import (
    ConfigurationError,
    load_config,
    validate_install_email,
    validate_install_email_for_home,
)
from sherlock_collector.discovery import discover_rollouts
from sherlock_collector.hook import (
    CODEX_HOOK_EVENTS,
    HOOK_EVENTS,
    POST_TOOL_DEBOUNCE_SECONDS,
    HookResult,
    run_hook,
)
from sherlock_collector.spool import secure_lock


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "packages" / "telemetry-collector" / "src"
LAUNCHER = ROOT / "plugins" / "sherlock" / "scripts" / "run_hook.py"
INSTALLER = ROOT / "plugins" / "sherlock" / "scripts" / "install.py"
HOOKS = ROOT / "plugins" / "sherlock" / "hooks" / "hooks.json"
IDENTITY_CONFIG = {
    "name": "Test User",
    "github_id": "test-user",
    "email": "test@example.com",
    "installation_id": "00000000-0000-4000-8000-000000000001",
}


def create_threads_database(path: Path, rows: list[dict[str, object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            """
            create table threads (
              id text primary key,
              rollout_path text not null,
              updated_at integer not null,
              updated_at_ms integer,
              archived integer not null default 0,
              thread_source text
            )
            """
        )
        connection.executemany(
            """
            insert into threads (
              id, rollout_path, updated_at, updated_at_ms, archived, thread_source
            ) values (?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    row["id"],
                    str(row["rollout_path"]),
                    int(
                        row.get("updated_at")
                        or (int(row["updated_at_ms"]) // 1000)
                    ),
                    row["updated_at_ms"],
                    row.get("archived", 0),
                    row.get("thread_source", "user"),
                )
                for row in rows
            ],
        )
        connection.commit()
    finally:
        connection.close()


def codex_session_meta(session_id: str, parent_id: str | None = None) -> str:
    payload: dict[str, object] = {"id": session_id, "source": "cli"}
    if parent_id is not None:
        payload["source"] = {"subagent": {"other": "worker"}}
        payload["parent_thread_id"] = parent_id
    return json.dumps({"type": "session_meta", "payload": payload}) + "\n"


class DiscoveryTests(unittest.TestCase):
    def test_discovers_recent_rollouts_including_archived_without_history_scan(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            sessions = codex_home / "sessions" / "2026" / "08" / "15"
            sessions.mkdir(parents=True)
            recent = sessions / "rollout-recent.jsonl"
            old = sessions / "rollout-old.jsonl"
            archived = sessions / "rollout-archived.jsonl"
            for path in (recent, old, archived):
                path.write_text('{"type":"event"}\n', encoding="utf-8")
            now_ms = int(time.time() * 1000)
            create_threads_database(
                codex_home / "state_5.sqlite",
                [
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": recent,
                        "updated_at_ms": now_ms,
                    },
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": old,
                        "updated_at_ms": now_ms - 48 * 60 * 60 * 1000,
                    },
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": archived,
                        "updated_at_ms": now_ms,
                        "archived": 1,
                    },
                ],
            )

            result = discover_rollouts(codex_home)

            self.assertEqual(set(result.paths), {recent.resolve(), archived.resolve()})
            self.assertEqual(len(result.native_session_ids), 2)
            self.assertEqual(result.errors, ())

    def test_history_scan_discovers_recent_unindexed_and_archived_rollouts(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            session_id = "11111111-1111-4111-8111-111111111111"
            archived_id = "22222222-2222-4222-8222-222222222222"
            recent = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "21"
                / f"rollout-2026-08-21T00-00-00-{session_id}.jsonl"
            )
            archived = (
                codex_home
                / "archived_sessions"
                / f"rollout-2026-08-21T00-00-00-{archived_id}.jsonl"
            )
            old = recent.with_name("rollout-old.jsonl")
            for path in (recent, archived, old):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('{"type":"event"}\n', encoding="utf-8")
            now_ns = time.time_ns()
            os.utime(recent, ns=(now_ns - 2_000_000_000, now_ns - 2_000_000_000))
            os.utime(archived, ns=(now_ns - 1_000_000_000, now_ns - 1_000_000_000))
            os.utime(old, ns=(now_ns - 48 * 60 * 60 * 1_000_000_000,) * 2)

            indexed_only = discover_rollouts(codex_home)
            result = discover_rollouts(codex_home, scan_recent_files=True)

            self.assertEqual(indexed_only.paths, ())
            self.assertEqual(result.paths, (archived.resolve(), recent.resolve()))
            self.assertEqual(
                result.native_session_ids,
                {
                    str(archived.resolve()): archived_id,
                    str(recent.resolve()): session_id,
                },
            )
            self.assertEqual(set(result.source_snapshots), set(map(str, result.paths)))
            self.assertEqual(
                result.selected_bytes,
                recent.stat().st_size + archived.stat().st_size,
            )
            self.assertEqual(result.invalid_count, 0)

    def test_hook_payload_path_is_available_before_sqlite_registration(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            rollout = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "15"
                / "rollout-live.jsonl"
            )
            rollout.parent.mkdir(parents=True)
            session_id = str(uuid.uuid4())
            rollout.write_text(
                codex_session_meta(session_id) + '{"type":"event"}\n',
                encoding="utf-8",
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={
                    "session_id": session_id,
                    "transcript_path": str(rollout),
                },
            )

            self.assertEqual(result.paths, (rollout.resolve(),))
            self.assertEqual(
                result.native_session_ids[str(rollout.resolve())], session_id
            )

    def test_subagent_payload_path_uses_agent_native_session_id(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            rollout = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "15"
                / "rollout-agent.jsonl"
            )
            rollout.parent.mkdir(parents=True)
            parent_session_id = str(uuid.uuid4())
            agent_id = str(uuid.uuid4())
            rollout.write_text(
                codex_session_meta(agent_id, parent_session_id)
                + '{"type":"event"}\n',
                encoding="utf-8",
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={
                    "session_id": parent_session_id,
                    "agent_id": agent_id,
                    "agent_transcript_path": str(rollout),
                },
            )

            self.assertEqual(result.paths, (rollout.resolve(),))
            self.assertEqual(
                result.native_session_ids[str(rollout.resolve())], agent_id
            )
            self.assertEqual(
                result.parent_native_session_ids[str(rollout.resolve())],
                parent_session_id,
            )

    def test_payload_path_is_prioritized_and_outside_files_are_rejected(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            sessions = codex_home / "sessions" / "2026" / "08" / "15"
            sessions.mkdir(parents=True)
            current = sessions / "rollout-current.jsonl"
            recent = sessions / "rollout-recent.jsonl"
            outside = root / "rollout-outside.jsonl"
            for path in (current, recent, outside):
                path.write_text('{"type":"event"}\n', encoding="utf-8")
            current.write_text(
                codex_session_meta(str(uuid.uuid4())) + '{"type":"event"}\n',
                encoding="utf-8",
            )
            create_threads_database(
                codex_home / "state_5.sqlite",
                [
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": recent,
                        "updated_at_ms": int(time.time() * 1000) + 10_000,
                    },
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": outside,
                        "updated_at_ms": int(time.time() * 1000) + 20_000,
                    },
                ],
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={"transcript_path": str(current)},
            )

            self.assertEqual(result.paths, (current.resolve(), recent.resolve()))

    def test_legacy_row_with_null_millisecond_timestamp_is_discovered(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            rollout = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "15"
                / "rollout-legacy.jsonl"
            )
            rollout.parent.mkdir(parents=True)
            rollout.write_text('{"type":"event"}\n', encoding="utf-8")
            create_threads_database(
                codex_home / "state_5.sqlite",
                [
                    {
                        "id": str(uuid.uuid4()),
                        "rollout_path": rollout,
                        "updated_at": int(time.time()),
                        "updated_at_ms": None,
                    }
                ],
            )

            result = discover_rollouts(codex_home)

            self.assertEqual(result.paths, (rollout.resolve(),))


    def _subagent_rollout(self, codex_home: Path, child_id: str) -> Path:
        rollout = (
            codex_home
            / "sessions"
            / "2026"
            / "10"
            / "20"
            / f"rollout-2026-10-20T00-00-00-{child_id}.jsonl"
        )
        rollout.parent.mkdir(parents=True, exist_ok=True)
        return rollout

    def test_tool_hook_inside_subagent_labels_rollout_by_session_meta(self):
        # Codex fires PreToolUse/PostToolUse inside a subagent with the
        # parent's session_id but the subagent's own rollout path (COR-4920).
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            parent_id = str(uuid.uuid4())
            child_id = str(uuid.uuid4())
            rollout = self._subagent_rollout(codex_home, child_id)
            rollout.write_text(
                codex_session_meta(child_id, parent_id) + '{"type":"event"}\n',
                encoding="utf-8",
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={
                    "session_id": parent_id,
                    "transcript_path": str(rollout),
                },
            )

            self.assertEqual(result.paths, (rollout.resolve(),))
            self.assertEqual(result.priority_count, 1)
            self.assertEqual(
                result.native_session_ids, {str(rollout.resolve()): child_id}
            )
            self.assertEqual(
                result.parent_native_session_ids,
                {str(rollout.resolve()): parent_id},
            )

    def test_tool_hook_parent_hint_links_subagent_without_parent_thread_id(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            parent_id = str(uuid.uuid4())
            child_id = str(uuid.uuid4())
            rollout = self._subagent_rollout(codex_home, child_id)
            rollout.write_text(
                codex_session_meta(child_id) + '{"type":"event"}\n',
                encoding="utf-8",
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={
                    "session_id": parent_id,
                    "transcript_path": str(rollout),
                },
            )

            self.assertEqual(
                result.native_session_ids[str(rollout.resolve())], child_id
            )
            self.assertEqual(
                result.parent_native_session_ids[str(rollout.resolve())],
                parent_id,
            )

    def test_hook_matching_session_meta_keeps_label_without_parent(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            session_id = str(uuid.uuid4())
            rollout = self._subagent_rollout(codex_home, session_id)
            rollout.write_text(
                codex_session_meta(session_id) + '{"type":"event"}\n',
                encoding="utf-8",
            )

            result = discover_rollouts(
                codex_home,
                hook_payload={
                    "session_id": session_id,
                    "transcript_path": str(rollout),
                },
            )

            self.assertEqual(result.paths, (rollout.resolve(),))
            self.assertEqual(
                result.native_session_ids, {str(rollout.resolve()): session_id}
            )
            self.assertEqual(result.parent_native_session_ids, {})

    def test_hook_rollout_without_session_meta_is_deferred(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            parent_id = str(uuid.uuid4())
            child_id = str(uuid.uuid4())
            rollout = self._subagent_rollout(codex_home, child_id)
            meta = codex_session_meta(child_id, parent_id)
            payload = {"session_id": parent_id, "transcript_path": str(rollout)}

            for partial in ("", meta[:40], '{"type":"event"}\n'):
                rollout.write_text(partial, encoding="utf-8")
                result = discover_rollouts(codex_home, hook_payload=payload)
                self.assertEqual(result.paths, ())
                self.assertEqual(result.native_session_ids, {})
                self.assertEqual(result.priority_count, 0)

            rollout.write_text(meta, encoding="utf-8")
            result = discover_rollouts(codex_home, hook_payload=payload)
            self.assertEqual(
                result.native_session_ids, {str(rollout.resolve()): child_id}
            )

    def test_recent_file_scan_reports_codex_subagent_parent(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            parent_id = str(uuid.uuid4())
            child_id = str(uuid.uuid4())
            rollout = self._subagent_rollout(codex_home, child_id)
            rollout.write_text(
                codex_session_meta(child_id, parent_id), encoding="utf-8"
            )

            result = discover_rollouts(codex_home, scan_recent_files=True)

            self.assertEqual(
                result.native_session_ids, {str(rollout.resolve()): child_id}
            )
            self.assertEqual(
                result.parent_native_session_ids,
                {str(rollout.resolve()): parent_id},
            )


class ConfigurationTests(unittest.TestCase):
    def test_install_email_domain_accepts_only_e3_and_sixtyfour(self):
        self.assertEqual(validate_install_email("Ada@E3GROUP.AI"), "ada@e3group.ai")
        self.assertEqual(
            validate_install_email("Dev@SixtyFour.AI"), "dev@sixtyfour.ai"
        )
        for email in (
            "outsider@example.com",
            "user@sub.e3group.ai",
            "user@e3group.ai.example",
        ):
            with self.subTest(email=email):
                with self.assertRaisesRegex(ConfigurationError, "work domain"):
                    validate_install_email(email)

    def test_install_email_change_requires_a_separate_clean_collector_home(self):
        with TemporaryDirectory() as temporary:
            collector_home = Path(temporary) / "codex"
            config = collector_home / "sherlock" / "collector.json"
            config.parent.mkdir(parents=True)
            config.write_text(
                json.dumps({**IDENTITY_CONFIG, "email": "user@e3group.ai"}),
                encoding="utf-8",
            )
            config.chmod(0o600)

            self.assertEqual(
                validate_install_email_for_home("USER@E3GROUP.AI", collector_home),
                "user@e3group.ai",
            )
            with self.assertRaisesRegex(ConfigurationError, "separate clean"):
                validate_install_email_for_home("user@sixtyfour.ai", collector_home)

    def test_install_rejects_orphaned_pending_and_processing_spool_items(self):
        for state in ("pending", "processing"):
            with self.subTest(state=state), TemporaryDirectory() as temporary:
                collector_home = Path(temporary) / "codex"
                artifact = (
                    collector_home
                    / "sherlock"
                    / "telemetry"
                    / "queue"
                    / state
                    / "orphaned.json"
                )
                artifact.parent.mkdir(parents=True)
                artifact.write_text('{"immutable":"telemetry"}\n', encoding="utf-8")

                with self.assertRaisesRegex(ConfigurationError, "recover the config"):
                    validate_install_email_for_home("user@e3group.ai", collector_home)
                self.assertEqual(
                    artifact.read_text(encoding="utf-8"),
                    '{"immutable":"telemetry"}\n',
                )

    def test_installed_config_pins_drain_email_and_installation_id(self):
        with TemporaryDirectory() as temporary:
            collector_home = Path(temporary) / "codex"
            config = collector_home / "sherlock" / "collector.json"
            pending = (
                collector_home
                / "sherlock"
                / "telemetry"
                / "queue"
                / "pending"
                / "queued.json"
            )
            config.parent.mkdir(parents=True)
            pending.parent.mkdir(parents=True)
            config.write_text(
                json.dumps(
                    {
                        "endpoint": "https://example.test/functions/v1/ingest",
                        **IDENTITY_CONFIG,
                        "email": "user@e3group.ai",
                    }
                ),
                encoding="utf-8",
            )
            config.chmod(0o600)
            pending.write_text('{"immutable":"telemetry"}\n', encoding="utf-8")

            with patch.dict(
                os.environ,
                {"SHERLOCK_EMAIL": "USER@E3GROUP.AI"},
                clear=True,
            ):
                self.assertEqual(load_config(config).identity.email, "user@e3group.ai")
            with patch.dict(
                os.environ,
                {"SHERLOCK_EMAIL": "user@sixtyfour.ai"},
                clear=True,
            ):
                with self.assertRaisesRegex(ConfigurationError, "must match"):
                    load_config(config)
            with patch.dict(
                os.environ,
                {
                    "SHERLOCK_INSTALLATION_ID":
                        "00000000-0000-4000-8000-000000000002"
                },
                clear=True,
            ):
                with self.assertRaisesRegex(ConfigurationError, "must match"):
                    load_config(config)
            self.assertEqual(
                pending.read_text(encoding="utf-8"),
                '{"immutable":"telemetry"}\n',
            )

    def test_env_only_drain_rejects_orphaned_source_home_spool(self):
        environment = {
            "SHERLOCK_INGEST_URL": "https://example.test/functions/v1/ingest",
            "SHERLOCK_NAME": "Moved User",
            "SHERLOCK_GITHUB_ID": "moved-user",
            "SHERLOCK_EMAIL": "user@sixtyfour.ai",
            "SHERLOCK_INSTALLATION_ID":
                "00000000-0000-4000-8000-000000000002",
        }
        for state in ("pending", "processing"):
            with self.subTest(state=state), TemporaryDirectory() as temporary:
                root = Path(temporary)
                source_home = root / "codex"
                custom_config = root / "custom" / "missing.json"
                artifact = (
                    source_home
                    / "sherlock"
                    / "telemetry"
                    / "queue"
                    / state
                    / "orphaned.json"
                )
                artifact.parent.mkdir(parents=True)
                artifact.write_text(
                    '{"immutable":"telemetry"}\n', encoding="utf-8"
                )

                with patch.dict(os.environ, environment, clear=True):
                    with self.assertRaisesRegex(
                        ConfigurationError, "recover the config"
                    ):
                        load_config(custom_config, codex_home=source_home)

                self.assertEqual(
                    artifact.read_text(encoding="utf-8"),
                    '{"immutable":"telemetry"}\n',
                )

    def test_env_only_config_loads_when_source_home_has_no_spool(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source_home = root / "codex"
            custom_config = root / "custom" / "missing.json"
            with patch.dict(
                os.environ,
                {
                    "SHERLOCK_INGEST_URL":
                        "https://example.test/functions/v1/ingest",
                    "SHERLOCK_NAME": "Clean User",
                    "SHERLOCK_GITHUB_ID": "clean-user",
                    "SHERLOCK_EMAIL": "user@e3group.ai",
                    "SHERLOCK_INSTALLATION_ID":
                        "00000000-0000-4000-8000-000000000001",
                },
                clear=True,
            ):
                loaded = load_config(custom_config, codex_home=source_home)

            self.assertEqual(loaded.identity.email, "user@e3group.ai")
            self.assertEqual(
                loaded.identity.installation_id,
                "00000000-0000-4000-8000-000000000001",
            )

    def test_owner_only_config_loads_and_group_readable_config_is_rejected(self):
        with TemporaryDirectory() as temporary:
            path = Path(temporary) / "collector.json"
            path.write_text(
                json.dumps(
                    {
                        "endpoint": "https://example.test/functions/v1/ingest",
                        "token": "opaque-test-token",
                        **IDENTITY_CONFIG,
                    }
                ),
                encoding="utf-8",
            )
            path.chmod(0o600)

            loaded = load_config(path)

            self.assertEqual(
                loaded.endpoint,
                "https://example.test/functions/v1/ingest",
            )
            self.assertEqual(loaded.identity.email, "test@example.com")
            path.chmod(0o640)
            with self.assertRaisesRegex(ConfigurationError, "owner-only"):
                load_config(path)

    def test_endpoint_environment_override_does_not_require_a_token(self):
        with TemporaryDirectory() as temporary:
            path = Path(temporary) / "collector.json"
            path.write_text(json.dumps(IDENTITY_CONFIG), encoding="utf-8")
            path.chmod(0o600)
            with patch.dict(
                os.environ,
                {"SHERLOCK_INGEST_URL": "https://example.test/ingest"},
                clear=True,
            ):
                loaded = load_config(path)

            self.assertEqual(loaded.endpoint, "https://example.test/ingest")

    def test_saved_supabase_endpoint_moves_without_rewriting_the_config(self):
        old = (
            "https://psmuyotyyojrkojycyzz.supabase.co"
            "/functions/v1/sherlock-rollout-ingest"
        )
        new = "https://ingest.sherlock.e3g.ai/functions/v1/sherlock-rollout-ingest"
        with TemporaryDirectory() as temporary:
            path = Path(temporary) / "collector.json"
            path.write_text(
                json.dumps({"endpoint": old, **IDENTITY_CONFIG}), encoding="utf-8"
            )
            path.chmod(0o600)
            before = path.read_bytes()
            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(load_config(path).endpoint, new)
            self.assertEqual(path.read_bytes(), before)
        for installer in ("install.sh", "install-claude.sh"):
            self.assertIn(
                f'DEFAULT_ENDPOINT="{new}"', (ROOT / installer).read_text()
            )

    def test_installer_copies_runtime_and_writes_identity_only_config(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(INSTALLER),
                    "--endpoint",
                    "https://example.test/functions/v1/ingest",
                    "--codex-home",
                    str(codex_home),
                    "--name",
                    "Test User",
                    "--github-id",
                    "test-user",
                    "--email",
                    "TEST@e3group.ai",
                ],
                check=True,
                capture_output=True,
                text=True,
            )

            self.assertEqual(completed.returncode, 0, completed.stderr)
            config = codex_home / "sherlock" / "collector.json"
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            self.assertTrue(
                (
                    codex_home
                    / "sherlock"
                    / "runtime"
                    / "sherlock_collector"
                    / "cli.py"
                ).is_file()
            )
            installed = json.loads(config.read_text(encoding="utf-8"))
            self.assertNotIn("token", installed)
            self.assertEqual(installed["email"], "test@e3group.ai")
            self.assertEqual(installed["github_id"], "test-user")
            self.assertEqual(
                uuid.UUID(installed["installation_id"]).version,
                4,
            )

    def test_installer_rejects_invalid_endpoint_before_writing_config(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(INSTALLER),
                    "--endpoint",
                    "http://example.test/ingest",
                    "--codex-home",
                    str(codex_home),
                    "--name",
                    "Test User",
                    "--github-id",
                    "test-user",
                    "--email",
                    "test@e3group.ai",
                ],
                check=False,
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(completed.returncode, 0)
            self.assertFalse((codex_home / "sherlock" / "collector.json").exists())

    def test_installer_reuses_the_machine_installation_id(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            command = [
                sys.executable,
                str(INSTALLER),
                "--endpoint",
                "https://example.test/functions/v1/ingest",
                "--codex-home",
                str(codex_home),
                "--name",
                "Test User",
                "--github-id",
                "test-user",
                "--email",
                "test@e3group.ai",
            ]

            subprocess.run(command, check=True, capture_output=True)
            config = codex_home / "sherlock" / "collector.json"
            first = json.loads(config.read_text(encoding="utf-8"))["installation_id"]
            command[-1] = "TEST@E3GROUP.AI"
            subprocess.run(command, check=True, capture_output=True)
            second = json.loads(config.read_text(encoding="utf-8"))["installation_id"]

            self.assertEqual(first, second)

    def test_installer_rejects_email_change_without_mutating_collector_home(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            sherlock_root = codex_home / "sherlock"
            runtime_marker = sherlock_root / "runtime" / "existing.txt"
            spool_marker = (
                sherlock_root
                / "telemetry"
                / "queue"
                / "pending"
                / "pending.json"
            )
            config = sherlock_root / "collector.json"
            runtime_marker.parent.mkdir(parents=True)
            spool_marker.parent.mkdir(parents=True)
            runtime_marker.write_text("existing runtime", encoding="utf-8")
            spool_marker.write_text("pending telemetry", encoding="utf-8")
            config.write_text(
                json.dumps(
                    {
                        "endpoint": "https://example.test/functions/v1/ingest",
                        "name": "Existing User",
                        "github_id": "existing-user",
                        "email": "user@e3group.ai",
                        "installation_id": "00000000-0000-4000-8000-000000000001",
                    }
                ),
                encoding="utf-8",
            )
            config.chmod(0o600)
            before = {
                path: path.read_bytes()
                for path in (config, runtime_marker, spool_marker)
            }

            completed = subprocess.run(
                [
                    sys.executable,
                    str(INSTALLER),
                    "--endpoint",
                    "https://example.test/functions/v1/ingest",
                    "--codex-home",
                    str(codex_home),
                    "--name",
                    "Moved User",
                    "--github-id",
                    "moved-user",
                    "--email",
                    "user@sixtyfour.ai",
                ],
                check=False,
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("separate clean collector home", completed.stderr)
            for path, contents in before.items():
                self.assertEqual(path.read_bytes(), contents)

    def test_installer_rejects_orphaned_spool_without_mutation(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            pending = (
                codex_home
                / "sherlock"
                / "telemetry"
                / "queue"
                / "processing"
                / "orphaned.json"
            )
            pending.parent.mkdir(parents=True)
            pending.write_text('{"immutable":"telemetry"}\n', encoding="utf-8")

            completed = subprocess.run(
                [
                    sys.executable,
                    str(INSTALLER),
                    "--endpoint",
                    "https://example.test/functions/v1/ingest",
                    "--codex-home",
                    str(codex_home),
                    "--name",
                    "Recovered User",
                    "--github-id",
                    "recovered-user",
                    "--email",
                    "user@e3group.ai",
                ],
                check=False,
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("recover the config", completed.stderr)
            self.assertEqual(
                pending.read_text(encoding="utf-8"),
                '{"immutable":"telemetry"}\n',
            )
            self.assertFalse((codex_home / "sherlock" / "runtime").exists())
            self.assertFalse((codex_home / "sherlock" / "collector.json").exists())

    def test_installer_rejects_unapproved_domain_before_writing_runtime_or_config(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(INSTALLER),
                    "--endpoint",
                    "https://example.test/functions/v1/ingest",
                    "--codex-home",
                    str(codex_home),
                    "--name",
                    "Test User",
                    "--github-id",
                    "test-user",
                    "--email",
                    "outsider@example.com",
                ],
                check=False,
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("work domain", completed.stderr)
            self.assertFalse((codex_home / "sherlock").exists())


class HookCompanionTests(unittest.TestCase):
    def test_manifest_events_match_supported_events(self):
        hooks = json.loads(HOOKS.read_text(encoding="utf-8"))["hooks"]

        self.assertEqual(set(hooks), CODEX_HOOK_EVENTS)
        self.assertTrue(set(hooks).issubset(HOOK_EVENTS))
        for event_name, entries in hooks.items():
            command = entries[0]["hooks"][0]
            self.assertNotIn("async", command, event_name)
        for event_name in (
            "PostToolUse",
            "PostCompact",
            "SubagentStart",
            "SubagentStop",
        ):
            command = hooks[event_name][0]["hooks"][0]
            self.assertEqual(command["timeout"], 30)

    def test_configured_hook_commands_are_fail_open(self):
        hooks = json.loads(HOOKS.read_text(encoding="utf-8"))["hooks"]
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            script = (
                codex_home
                / "plugins"
                / "cache"
                / "marketplace"
                / "sherlock"
                / "test-version"
                / "scripts"
                / "run_hook.py"
            )
            script.parent.mkdir(parents=True)
            script.write_text("raise SystemExit(9)\n", encoding="utf-8")
            environment = os.environ.copy()
            environment["CODEX_HOME"] = str(codex_home)

            for event_name, entries in hooks.items():
                with self.subTest(event_name=event_name):
                    command = entries[0]["hooks"][0]["command"]
                    completed = subprocess.run(
                        command,
                        shell=True,
                        check=False,
                        capture_output=True,
                        text=True,
                        env=environment,
                    )
                    self.assertEqual(completed.returncode, 0)


class HookIntegrationTests(unittest.TestCase):
    def _fixture(self, root: Path) -> tuple[Path, Path]:
        codex_home = root / "codex"
        rollout = (
            codex_home
            / "sessions"
            / "2026"
            / "08"
            / "15"
            / "rollout-test.jsonl"
        )
        rollout.parent.mkdir(parents=True)
        rollout.write_text(
            '{"type":"event_msg","timestamp":"2026-08-15T00:00:00Z"}\n',
            encoding="utf-8",
        )
        create_threads_database(
            codex_home / "state_5.sqlite",
            [
                {
                    "id": str(uuid.uuid4()),
                    "rollout_path": rollout,
                    "updated_at_ms": int(time.time() * 1000),
                }
            ],
        )
        return codex_home, rollout

    def test_exact_launcher_returns_valid_success_when_runtime_is_missing(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            launcher = (
                codex_home
                / "plugins"
                / "cache"
                / "marketplace"
                / "sherlock"
                / "v1"
                / "scripts"
                / "run_hook.py"
            )
            launcher.parent.mkdir(parents=True)
            launcher.write_bytes(LAUNCHER.read_bytes())
            environment = {**os.environ, "CODEX_HOME": str(codex_home)}
            environment.pop("SHERLOCK_COLLECTOR_SOURCE", None)

            completed = subprocess.run(
                [sys.executable, str(launcher), "Stop"],
                input="{}",
                check=False,
                capture_output=True,
                text=True,
                env=environment,
            )

            self.assertEqual(completed.returncode, 0)
            self.assertEqual(completed.stdout, '{"continue":true}\n')
            self.assertEqual(completed.stderr, "")

    def test_exact_launcher_returns_quickly_when_network_is_down(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            config_dir = codex_home / "sherlock"
            config_dir.mkdir(parents=True)
            config_dir.chmod(0o700)
            config = config_dir / "collector.json"
            config.write_text(
                json.dumps(
                    {
                        "endpoint": "http://127.0.0.1:9/ingest",
                        **IDENTITY_CONFIG,
                    }
                ),
                encoding="utf-8",
            )
            config.chmod(0o600)
            environment = os.environ.copy()
            environment.update(
                {
                    "CODEX_HOME": str(codex_home),
                    "SHERLOCK_COLLECTOR_SOURCE": str(SOURCE),
                    "SHERLOCK_CONFIG_PATH": str(config),
                }
            )

            started = time.monotonic()
            completed = subprocess.run(
                [sys.executable, str(LAUNCHER), "SessionStart"],
                input="{}",
                check=True,
                capture_output=True,
                text=True,
                env=environment,
            )
            elapsed = time.monotonic() - started

            self.assertLess(elapsed, 1.0)
            self.assertEqual(completed.stdout, '{"continue":true}\n')
            state_root = codex_home / "sherlock" / "telemetry"
            self.assertTrue((state_root / "rollout-state.json").is_file())
            self.assertEqual(
                len(list((state_root / "queue").glob("*/*.json"))),
                1,
            )

    def test_session_start_keeps_current_rollout_live_and_backfills_recent_one(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            current_id = "33333333-3333-4333-8333-333333333333"
            recent_id = "44444444-4444-4444-8444-444444444444"
            current = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "21"
                / f"rollout-2026-08-21T00-00-01-{current_id}.jsonl"
            )
            recent = current.with_name(
                f"rollout-2026-08-21T00-00-00-{recent_id}.jsonl"
            )
            current.parent.mkdir(parents=True)
            source = codex_session_meta(current_id).encode() + b'{"type":"event_msg"}\n'
            current.write_bytes(source)
            recent.write_bytes(source.replace(current_id.encode(), recent_id.encode()))
            state_root = codex_home / "sherlock" / "telemetry"

            with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                result = run_hook(
                    "SessionStart",
                    {
                        "session_id": current_id,
                        "transcript_path": str(current),
                    },
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertEqual(result.discovered, 2)
            self.assertEqual(result.enqueued, 2)
            self.assertEqual(result.captured_bytes, len(source) * 2)
            self.assertEqual(popen.call_count, 1)
            pending = list((state_root / "queue" / "pending").glob("*.json"))
            self.assertEqual(len(pending), 2)
            items = {
                item["manifest"]["observed_native_session_id"]: item
                for path in pending
                for item in [json.loads(path.read_text(encoding="utf-8"))]
            }
            self.assertNotIn("workload_class", items[current_id]["metadata"])
            self.assertEqual(
                items[recent_id]["metadata"]["workload_class"],
                "backfill",
            )

    def test_post_tool_use_inside_subagent_uploads_under_subagent_id(self):
        with TemporaryDirectory() as temporary:
            codex_home = Path(temporary) / "codex"
            parent_id = "99999999-9999-4999-8999-999999999999"
            child_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
            child = (
                codex_home
                / "sessions"
                / "2026"
                / "10"
                / "20"
                / f"rollout-2026-10-20T00-00-00-{child_id}.jsonl"
            )
            child.parent.mkdir(parents=True)
            child.write_text(
                codex_session_meta(child_id, parent_id)
                + '{"type":"event_msg"}\n',
                encoding="utf-8",
            )
            state_root = codex_home / "sherlock" / "telemetry"

            with patch("sherlock_collector.hook.subprocess.Popen"):
                result = run_hook(
                    "PostToolUse",
                    {
                        "session_id": parent_id,
                        "transcript_path": str(child),
                        "tool_name": "shell",
                    },
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertEqual(result.enqueued, 1)
            [pending] = list((state_root / "queue" / "pending").glob("*.json"))
            manifest = json.loads(pending.read_text(encoding="utf-8"))["manifest"]
            self.assertEqual(manifest["observed_native_session_id"], child_id)
            self.assertEqual(
                manifest["observed_parent_native_session_id"], parent_id
            )

    def test_subagent_start_captures_recent_child_before_sqlite_registration(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            child_id = "55555555-5555-4555-8555-555555555555"
            parent_id = "66666666-6666-4666-8666-666666666666"
            child = (
                codex_home
                / "sessions"
                / Path(time.strftime("%Y/%m/%d", time.gmtime()))
                / f"rollout-2026-08-28T17-00-00-{child_id}.jsonl"
            )
            child.parent.mkdir(parents=True)
            source = (
                json.dumps(
                    {
                        "type": "session_meta",
                        "payload": {
                            "id": child_id,
                            "source": {"subagent": {"other": "worker"}},
                            "parent_thread_id": parent_id,
                            "root_thread_id": parent_id,
                        },
                    }
                )
                + "\n"
            ).encode()
            child.write_bytes(source)
            competing_id = "88888888-8888-4888-8888-888888888888"
            competing = child.with_name(
                f"rollout-2026-08-28T17-00-01-{competing_id}.jsonl"
            )
            competing.write_text(
                json.dumps(
                    {
                        "type": "session_meta",
                        "payload": {
                            "id": competing_id,
                            "source": "cli",
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            with competing.open("r+b") as handle:
                handle.seek(65 * 1024 * 1024)
                handle.write(b"\n")
            newer_ns = time.time_ns() + 1_000_000_000
            os.utime(competing, ns=(newer_ns, newer_ns))
            stale = child.with_name(
                "rollout-2026-08-28T16-00-00-77777777-7777-4777-8777-777777777777.jsonl"
            )
            stale.write_bytes(source)
            stale_ns = time.time_ns() - 6 * 60 * 1_000_000_000
            os.utime(stale, ns=(stale_ns, stale_ns))
            state_root = codex_home / "sherlock" / "telemetry"

            with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                result = run_hook(
                    "SubagentStart",
                    {"session_id": parent_id},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertEqual(result.discovered, 1)
            self.assertEqual(result.enqueued, 1)
            self.assertEqual(result.captured_bytes, len(source))
            self.assertEqual(popen.call_count, 1)
            pending = list((state_root / "queue" / "pending").glob("*.json"))
            self.assertEqual(len(pending), 1)
            item = json.loads(pending[0].read_text(encoding="utf-8"))
            self.assertEqual(
                item["manifest"]["observed_native_session_id"], child_id
            )
            self.assertNotIn("workload_class", item["metadata"])

    def test_manual_codex_backfill_is_idempotent(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            session_id = "44444444-4444-4444-8444-444444444444"
            rollout = (
                codex_home
                / "sessions"
                / "2026"
                / "08"
                / "21"
                / f"rollout-2026-08-21T00-00-00-{session_id}.jsonl"
            )
            rollout.parent.mkdir(parents=True)
            source = b'{"type":"event_msg"}\n'
            rollout.write_bytes(source)
            state_root = codex_home / "sherlock" / "telemetry"
            command = [
                sys.executable,
                "-m",
                "sherlock_collector.cli",
                "--provider",
                "codex",
                "--codex-home",
                str(codex_home),
                "--state-root",
                str(state_root),
                "--config",
                str(root / "missing-config.json"),
                "backfill",
                "--lookback-seconds",
                str(24 * 60 * 60),
            ]
            environment = {**os.environ, "PYTHONPATH": str(SOURCE)}

            completed = subprocess.run(
                command,
                check=False,
                capture_output=True,
                text=True,
                env=environment,
            )
            repeated = subprocess.run(
                command,
                check=False,
                capture_output=True,
                text=True,
                env=environment,
            )

            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(repeated.returncode, 0, repeated.stderr)
            first = json.loads(completed.stdout)
            second = json.loads(repeated.stdout)
            self.assertEqual(first["status"], "complete")
            self.assertEqual(first["discovered"], 1)
            self.assertEqual(first["enqueued"], 1)
            self.assertEqual(first["captured_bytes"], len(source))
            self.assertEqual(second["enqueued"], 0)
            self.assertEqual(second["captured_bytes"], 0)
            pending = list((state_root / "queue" / "pending").glob("*.json"))
            self.assertEqual(len(pending), 1)
            item = json.loads(pending[0].read_text(encoding="utf-8"))
            self.assertEqual(item["metadata"]["workload_class"], "backfill")
            self.assertEqual(item["manifest"]["source_provider"], "codex")
            self.assertEqual(item["manifest"]["source_kind"], "rollout")

    def test_manual_codex_backfill_default_remains_24_hours(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home = root / "codex"
            codex_home.mkdir()
            state_root = root / "state"

            completed = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "sherlock_collector.cli",
                    "--provider",
                    "codex",
                    "--codex-home",
                    str(codex_home),
                    "--state-root",
                    str(state_root),
                    "backfill",
                ],
                check=False,
                capture_output=True,
                text=True,
                env={**os.environ, "PYTHONPATH": str(SOURCE)},
            )

            self.assertEqual(completed.returncode, 0, completed.stderr)
            outcome = json.loads(completed.stdout)
            self.assertEqual(outcome["lookback_seconds"], 24 * 60 * 60)
            self.assertEqual(outcome["selection"], "lookback")

    def test_exact_launcher_is_fail_open_when_local_state_is_corrupt(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            state_root = codex_home / "sherlock" / "telemetry"
            state_root.mkdir(parents=True)
            (state_root / "rollout-state.json").write_text(
                "not-json\n",
                encoding="utf-8",
            )
            environment = os.environ.copy()
            environment.update(
                {
                    "CODEX_HOME": str(codex_home),
                    "SHERLOCK_COLLECTOR_SOURCE": str(SOURCE),
                }
            )

            completed = subprocess.run(
                [sys.executable, str(LAUNCHER), "SessionStart"],
                input="{}",
                check=False,
                capture_output=True,
                text=True,
                env=environment,
            )

            self.assertEqual(completed.returncode, 0)
            self.assertEqual(completed.stdout, '{"continue":true}\n')
            self.assertIn("Sherlock telemetry capture failed", completed.stderr)

    def test_later_eligible_hook_starts_recovery_drain_without_new_bytes(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            drain_command = [sys.executable, "-c", "pass"]
            with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                first = run_hook(
                    "SessionStart",
                    {},
                    codex_home=codex_home,
                    drain_command=drain_command,
                )
                second = run_hook(
                    "UserPromptSubmit",
                    {},
                    codex_home=codex_home,
                    drain_command=drain_command,
                )

            self.assertEqual(first.enqueued, 1)
            self.assertEqual(second.enqueued, 0)
            self.assertEqual(popen.call_count, 2)

    def test_ordinary_post_tool_use_is_captured_then_debounced(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            state_root = root / "telemetry"
            first_ns = 1_000_000_000_000
            with (
                patch("sherlock_collector.hook.subprocess.Popen") as popen,
                patch(
                    "sherlock_collector.hook.time.time_ns",
                    side_effect=[
                        first_ns,
                        first_ns + 1,
                        first_ns
                        + POST_TOOL_DEBOUNCE_SECONDS * 1_000_000_000,
                    ],
                ),
            ):
                first = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )
                second = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )
                third = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertEqual(first.enqueued, 1)
            self.assertIsNone(first.skipped)
            self.assertEqual(second.skipped, "debounced")
            self.assertEqual(third.enqueued, 0)
            self.assertIsNone(third.skipped)
            self.assertEqual(popen.call_count, 2)
            throttle = state_root / "codex-post-tool-capture.json"
            self.assertEqual(throttle.stat().st_mode & 0o777, 0o600)
            self.assertEqual(state_root.stat().st_mode & 0o777, 0o700)

    def test_coordination_tools_bypass_ordinary_tool_debounce(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            state_root = root / "telemetry"
            with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                first = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )
                coordination = run_hook(
                    "PostToolUse",
                    {"tool_name": "collaboration.spawn_agent"},
                    codex_home=codex_home,
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertEqual(first.enqueued, 1)
            self.assertIsNone(coordination.skipped)
            self.assertEqual(popen.call_count, 2)

    def test_busy_ordinary_tool_capture_fails_open_without_a_drain(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            state_root = root / "telemetry"
            with secure_lock(state_root / "codex-post-tool-capture.lock") as lock:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                    result = run_hook(
                        "PostToolUse",
                        {"tool_name": "functions.exec"},
                        codex_home=root / "codex",
                        state_root=state_root,
                        drain_command=[sys.executable, "-c", "pass"],
                    )

            self.assertEqual(result.skipped, "busy")
            popen.assert_not_called()

    def test_capture_lock_contention_does_not_consume_debounce_window(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            state_root = root / "telemetry"
            with patch(
                "sherlock_collector.hook._capture_hook",
                side_effect=[
                    HookResult("PostToolUse", locked=True),
                    HookResult("PostToolUse"),
                ],
            ) as capture:
                first = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=root / "codex",
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )
                second = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=root / "codex",
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertTrue(first.locked)
            self.assertIsNone(second.skipped)
            self.assertEqual(capture.call_count, 2)

    def test_capture_failure_does_not_consume_debounce_window(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            state_root = root / "telemetry"
            with patch(
                "sherlock_collector.hook._capture_hook",
                side_effect=[RuntimeError("capture failed"), HookResult("PostToolUse")],
            ) as capture:
                with self.assertRaisesRegex(RuntimeError, "capture failed"):
                    run_hook(
                        "PostToolUse",
                        {"tool_name": "functions.exec"},
                        codex_home=root / "codex",
                        state_root=state_root,
                        drain_command=[sys.executable, "-c", "pass"],
                    )
                recovered = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=root / "codex",
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertIsNone(recovered.skipped)
            self.assertEqual(capture.call_count, 2)

    def test_corrupt_or_future_debounce_state_retries_capture(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            state_root = root / "telemetry"
            state_root.mkdir()
            state_path = state_root / "codex-post-tool-capture.json"
            state_path.write_bytes(b"\xff\xfe")
            with patch(
                "sherlock_collector.hook._capture_hook",
                return_value=HookResult("PostToolUse"),
            ) as capture:
                corrupt = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=root / "codex",
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )
                state_path.write_text(
                    json.dumps(
                        {
                            "state_version": 1,
                            "last_capture_ns": time.time_ns() + 60_000_000_000,
                        }
                    ),
                    encoding="utf-8",
                )
                future = run_hook(
                    "PostToolUse",
                    {"tool_name": "functions.exec"},
                    codex_home=root / "codex",
                    state_root=state_root,
                    drain_command=[sys.executable, "-c", "pass"],
                )

            self.assertIsNone(corrupt.skipped)
            self.assertIsNone(future.skipped)
            self.assertEqual(capture.call_count, 2)

    def test_new_lifecycle_hooks_always_capture(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            codex_home, _ = self._fixture(root)
            with patch("sherlock_collector.hook.subprocess.Popen") as popen:
                results = [
                    run_hook(
                        event_name,
                        {},
                        codex_home=codex_home,
                        state_root=root / "telemetry",
                        drain_command=[sys.executable, "-c", "pass"],
                    )
                    for event_name in (
                        "PostCompact",
                        "SubagentStart",
                        "SubagentStop",
                    )
                ]

            self.assertTrue(all(result.skipped is None for result in results))
            self.assertEqual(popen.call_count, 3)


if __name__ == "__main__":
    unittest.main()
