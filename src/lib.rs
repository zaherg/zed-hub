use serde::Deserialize;
use zed_extension_api::{
    self as zed, serde_json, settings::ContextServerSettings, ContextServerConfiguration,
    ContextServerId, Project, Result, SlashCommand, SlashCommandArgumentCompletion,
    SlashCommandOutput, SlashCommandOutputSection, Worktree,
};

const CONTEXT_SERVER_ID: &str = "hub";
const DEFAULT_BINARY_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/server/dist/hub");

const SETTINGS_SCHEMA: &str = r#"{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "HubSettings",
  "type": "object",
  "properties": {
    "binary_path": {
      "type": "string",
      "description": "Optional path to the compiled hub CLI binary. Leave empty to use the bundled binary."
    },
    "poll_timeout_seconds": {
      "type": "integer",
      "minimum": 5,
      "maximum": 45,
      "default": 25,
      "description": "Long-poll timeout in seconds (5-45) for wait_for_task and wait_for_reports. Kept under Zed's 60s MCP timeout."
    },
    "require_worktree": {
      "type": "boolean",
      "default": false,
      "description": "Warn executors if they register on the main checkout instead of a Git worktree."
    },
    "db_path": {
      "type": "string",
      "description": "Optional custom path to the shared SQLite hub database."
    }
  },
  "additionalProperties": false
}"#;

#[derive(Debug, Default, Deserialize)]
struct HubSettings {
    #[serde(default)]
    binary_path: Option<String>,
    #[serde(default)]
    poll_timeout_seconds: Option<u32>,
    #[serde(default)]
    require_worktree: Option<bool>,
    #[serde(default)]
    db_path: Option<String>,
}

fn strip_frontmatter(raw: &str) -> &str {
    let trimmed = raw.trim_start();
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let after = &rest[end + 4..];
            return after.trim_start_matches(['\r', '\n']);
        }
    }
    raw
}

struct HubExtension;

impl zed::Extension for HubExtension {
    fn new() -> Self {
        Self
    }

    fn context_server_command(
        &mut self,
        context_server_id: &ContextServerId,
        project: &Project,
    ) -> Result<zed::Command> {
        if context_server_id.as_ref() != CONTEXT_SERVER_ID {
            return Err(format!("Unknown context server: {}", context_server_id.as_ref()));
        }

        let settings = ContextServerSettings::for_project(CONTEXT_SERVER_ID, project)?;
        let parsed: HubSettings = match settings.settings {
            Some(val) => serde_json::from_value(val).unwrap_or_default(),
            None => HubSettings::default(),
        };

        let command = parsed
            .binary_path
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_BINARY_PATH.to_string());

        let mut env = Vec::new();
        if let Some(timeout) = parsed.poll_timeout_seconds {
            env.push(("HUB_POLL_TIMEOUT_SECONDS".into(), timeout.to_string()));
        }
        if let Some(require_wt) = parsed.require_worktree {
            env.push((
                "HUB_REQUIRE_WORKTREE".into(),
                if require_wt { "true" } else { "false" }.into(),
            ));
        }
        if let Some(db_path) = parsed.db_path.filter(|s| !s.trim().is_empty()) {
            env.push(("HUB_DB_PATH".into(), db_path));
        }

        Ok(zed::Command {
            command,
            args: vec!["mcp".into()],
            env,
        })
    }

    fn context_server_configuration(
        &mut self,
        context_server_id: &ContextServerId,
        _project: &Project,
    ) -> Result<Option<ContextServerConfiguration>> {
        if context_server_id.as_ref() != CONTEXT_SERVER_ID {
            return Ok(None);
        }

        Ok(Some(ContextServerConfiguration {
            installation_instructions: include_str!("../configuration/installation_instructions.md")
                .to_string(),
            default_settings: include_str!("../configuration/default_settings.jsonc").to_string(),
            settings_schema: SETTINGS_SCHEMA.to_string(),
        }))
    }

    fn complete_slash_command_argument(
        &self,
        command: SlashCommand,
        _args: Vec<String>,
    ) -> Result<Vec<SlashCommandArgumentCompletion>, String> {
        match command.name.as_str() {
            "exec" => Ok(vec![
                SlashCommandArgumentCompletion {
                    label: "backend".into(),
                    new_text: "backend".into(),
                    run_command: true,
                },
                SlashCommandArgumentCompletion {
                    label: "frontend".into(),
                    new_text: "frontend".into(),
                    run_command: true,
                },
                SlashCommandArgumentCompletion {
                    label: "tests".into(),
                    new_text: "tests".into(),
                    run_command: true,
                },
                SlashCommandArgumentCompletion {
                    label: "review".into(),
                    new_text: "review".into(),
                    run_command: true,
                },
            ]),
            _ => Ok(vec![]),
        }
    }

    fn run_slash_command(
        &self,
        command: SlashCommand,
        args: Vec<String>,
        _worktree: Option<&Worktree>,
    ) -> Result<SlashCommandOutput, String> {
        let joined = args.join(" ").trim().to_string();

        match command.name.as_str() {
            "orch" => {
                let body = strip_frontmatter(include_str!("../skills/orch/SKILL.md"));
                let text = if joined.is_empty() {
                    body.to_string()
                } else {
                    format!("{}\n\nGoal from user:\n{}", body, joined)
                };
                let label = if joined.is_empty() {
                    "Hub: Orchestrator".to_string()
                } else {
                    format!("Hub: Orchestrator ({})", joined)
                };
                Ok(SlashCommandOutput {
                    sections: vec![SlashCommandOutputSection {
                        range: (0..text.len()).into(),
                        label,
                    }],
                    text,
                })
            }
            "exec" => {
                let body = strip_frontmatter(include_str!("../skills/exec/SKILL.md"));
                let text = if joined.is_empty() {
                    body.to_string()
                } else {
                    format!("{}\n\nSpecialty tag: \"{}\"", body, joined)
                };
                let label = if joined.is_empty() {
                    "Hub: Executor".to_string()
                } else {
                    format!("Hub: Executor ({})", joined)
                };
                Ok(SlashCommandOutput {
                    sections: vec![SlashCommandOutputSection {
                        range: (0..text.len()).into(),
                        label,
                    }],
                    text,
                })
            }
            other => Err(format!("Unknown slash command: /{}", other)),
        }
    }
}

zed::register_extension!(HubExtension);
