//! HERDR-FORK: Refuse pasting a coordinator handoff command into a task pane.

pub const ROLE_LABEL: &str = "skill.role";

const HANDOFF_COMMANDS: [&str; 2] = ["/handoff_coordinator", "/tenantext:handoff_coordinator"];

/// Whether pasting `text` into a terminal with `skill.role` = `role` must be refused.
pub fn refuses_handoff_paste(text: &str, role: Option<&str>) -> bool {
    if !matches!(role, Some("worker" | "reviewer" | "researcher" | "scout")) {
        return false;
    }
    let trimmed = text.trim_start();
    HANDOFF_COMMANDS.iter().any(|cmd| {
        trimmed
            .strip_prefix(cmd)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
    })
}

pub fn notice(role: &str) -> (String, String) {
    ("Handoff command not pasted".into(), format!("This is a {role} pane."))
}

#[cfg(test)]
mod tests {
    use super::refuses_handoff_paste;

    #[test]
    fn handoff_command_is_refused_in_a_task_pane() {
        let cmd = "/tenantext:handoff_coordinator claude claude-opus-5-5 xhigh roles=worker:pi:google-ai-ultra/gemini-4-neon:high ";
        for role in ["worker", "reviewer", "researcher", "scout"] {
            assert!(refuses_handoff_paste(cmd, Some(role)), "{role}");
        }
        assert!(refuses_handoff_paste("/handoff_coordinator pi sol medium", Some("worker")));
        assert!(refuses_handoff_paste("  /handoff_coordinator", Some("worker")));
        assert!(refuses_handoff_paste("/tenantext:handoff_coordinator", Some("scout")));
        assert!(!refuses_handoff_paste(cmd, Some("coordinator")));
        assert!(!refuses_handoff_paste(cmd, None));
        assert!(!refuses_handoff_paste("echo /handoff_coordinator", Some("worker")));
        assert!(!refuses_handoff_paste("/handoff_coordinator_other", Some("worker")));
    }
}
