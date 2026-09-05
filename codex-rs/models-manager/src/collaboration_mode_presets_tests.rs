use super::*;
use pretty_assertions::assert_eq;

#[test]
fn preset_names_use_mode_display_names() {
    assert_eq!(plan_preset().name, ModeKind::Plan.display_name());
    assert_eq!(default_preset().name, ModeKind::Default.display_name());
    assert_eq!(
        division_of_labor_preset().name,
        ModeKind::DivisionOfLabor.display_name()
    );
    assert_eq!(plan_preset().model, None);
    assert_eq!(
        plan_preset().reasoning_effort,
        Some(Some(ReasoningEffort::High))
    );
    assert_eq!(default_preset().model, None);
    assert_eq!(default_preset().reasoning_effort, None);
}

#[test]
fn division_of_labor_preset_carries_the_orchestration_instructions() {
    let preset = division_of_labor_preset();
    assert_eq!(preset.mode, Some(ModeKind::DivisionOfLabor));
    assert_eq!(preset.reasoning_effort, None);
    let instructions = preset
        .developer_instructions
        .expect("division_of_labor preset should include instructions")
        .expect("division_of_labor instructions should be set");
    assert!(instructions.contains("开发分工优化模式"));
    assert!(instructions.contains("spawn_agent"));
    assert!(instructions.contains("fork_turns=\"none\""));
    assert!(instructions.contains("复盘 AI"));
    assert!(instructions.contains("codex exec"));
}

#[test]
fn builtin_presets_cover_every_tui_visible_mode() {
    let presets = builtin_collaboration_mode_presets();
    for mode in TUI_VISIBLE_COLLABORATION_MODES {
        assert!(
            presets.iter().any(|preset| preset.mode == Some(mode)),
            "missing builtin preset for TUI-visible mode {mode:?}"
        );
    }
}

#[test]
fn default_mode_instructions_replace_mode_names_placeholder() {
    let default_instructions = default_preset()
        .developer_instructions
        .expect("default preset should include instructions")
        .expect("default instructions should be set");

    assert!(!default_instructions.contains("{{KNOWN_MODE_NAMES}}"));

    let known_mode_names = format_mode_names(&TUI_VISIBLE_COLLABORATION_MODES);
    let expected_snippet = format!("Known mode names are {known_mode_names}.");
    assert!(default_instructions.contains(&expected_snippet));

    assert!(default_instructions.contains(
        "Use the `request_user_input` tool only when it is listed in the available tools"
    ));
    assert!(
        default_instructions.contains("ask the user directly with a concise plain-text question")
    );
}
