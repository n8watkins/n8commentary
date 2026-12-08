# PSScriptAnalyzer settings for tools\ci.ps1. Errors and warnings fail CI.
# Excluded rules, and why:
#   PSUseShouldProcessForStateChangingFunctions, PSUseApprovedVerbs,
#   PSUseSingularNouns: naming style of an internal tray script, not public cmdlets.
#   PSAvoidUsingWriteHost: the module scripts print to their own console on purpose.
#   PSReviewUnusedParameter: WinForms handlers must accept (sender, args).
#   PSUseDeclaredVarsMoreThanAssignments: false positives on $script: state,
#   closures and variables read by dot-sourced modules.
#   PSAvoidUsingEmptyCatchBlock: best-effort cleanup paths (disposal, kill).
@{
    Severity     = @("Error", "Warning")
    ExcludeRules = @(
        "PSUseShouldProcessForStateChangingFunctions",
        "PSUseApprovedVerbs",
        "PSUseSingularNouns",
        "PSAvoidUsingWriteHost",
        "PSReviewUnusedParameter",
        "PSUseDeclaredVarsMoreThanAssignments",
        "PSAvoidUsingEmptyCatchBlock"
    )
}
