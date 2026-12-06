import { test, type Page } from '@playwright/test';
import * as controlVisibility from './render-regression/renderRegressionControlVisibility.contracts';
import * as listEntry from './render-regression/renderRegressionListEntry.contracts';
import * as visualConsistency from './render-regression/renderRegressionVisualConsistency.contracts';
import * as walletConnection from './render-regression/renderRegressionWalletConnection.contracts';
import * as choiceFocus from './render-regression/renderRegressionChoiceFocus.contracts';
import * as mobileDrawer from './render-regression/renderRegressionMobileDrawer.contracts';
import * as secondaryText from './render-regression/renderRegressionSecondaryText.contracts';

import * as adminTests from './render-regression/renderRegressionAdmin.contracts';
import * as coreTests from './render-regression/renderRegressionCore.contracts';
import * as importAuthTests from './render-regression/renderRegressionImportAuth.contracts';
import { setupRenderRegressionErrorChecks } from './render-regression/renderRegressionHarness';
import * as walletDeviceTests from './render-regression/renderRegressionWalletDevice.contracts';

const ALL_WIDTHS = [1440, 390, 320] as const;
const WIDE_AND_MOBILE_WIDTHS = [1440, 390] as const;
const DRAWER_WIDTHS = [390, 320] as const;

async function sweepWidths(
  page: Page,
  widths: readonly number[],
  run: (width: number) => Promise<void>,
): Promise<void> {
  for (let index = 0; index < widths.length; index += 1) {
    const width = widths[index];
    if (index > 0) {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
    await page.setViewportSize({ width, height: 1000 });
    await run(width);
  }
}

test.describe('Route-level rendering regressions', () => {
  setupRenderRegressionErrorChecks();
  test.describe('with the balance chart time axis', () => {
    // Paired with the fixed clock these contracts set: tick labels are local
    // hours and dates, so the zone must not follow the host.
    test.use({ timezoneId: 'UTC', locale: 'en-US' });
    test('dashboard renders core cards and network-specific placeholders', coreTests.renderDashboardRendersCoreCardsAndNetworkSpecificPlaceholders);
    test('wallet list renders network-scoped cards and controls', coreTests.renderWalletListRendersNetworkScopedCardsAndControls);
  });
  test('wallet detail renders tab shells and empty-state content', coreTests.renderWalletDetailRendersTabShellsAndEmptyStateContent);
  test('device detail renders add-account flow options without crashing', coreTests.renderDeviceDetailRendersAddAccountFlowOptionsWithoutCrashing);
  test('wallet list route renders first-wallet empty state when no wallets exist', coreTests.renderWalletListRouteRendersFirstWalletEmptyStateWhenNoWalletsExist);
  test('settings route renders tab panels and notification sub-tabs', coreTests.renderSettingsRouteRendersTabPanelsAndNotificationSubTabs);
  test('admin system settings route renders access and websocket panels', adminTests.renderAdminSystemSettingsRouteRendersAccessAndWebsocketPanels);
  test('admin feature flags route renders grouped flags and audit panel', adminTests.renderAdminFeatureFlagsRouteRendersGroupedFlagsAndAuditPanel);
  test('admin node config route renders collapsible sections and key controls', adminTests.renderAdminNodeConfigRouteRendersCollapsibleSectionsAndKeyControls);
  test('admin monitoring route renders service cards and credentials', adminTests.renderAdminMonitoringRouteRendersServiceCardsAndCredentials);
  test('admin monitoring route renders error panel when services API fails', adminTests.renderAdminMonitoringRouteRendersErrorPanelWhenServicesAPIFails);
  test('admin variables route renders system variable controls', adminTests.renderAdminVariablesRouteRendersSystemVariableControls);
  test('admin base route redirects to admin system settings', adminTests.renderAdminBaseRouteRedirectsToAdminSystemSettings);
  test('admin users & groups route renders user and group panels', adminTests.renderAdminUsersAndGroupsRouteRendersUserAndGroupPanels);
  test('admin backup route renders tabs and encryption keys panel', adminTests.renderAdminBackupRouteRendersTabsAndEncryptionKeysPanel);
  test('admin audit logs route renders stats and table shell', adminTests.renderAdminAuditLogsRouteRendersStatsAndTableShell);
  test('admin audit logs route renders error panel when logs API fails', adminTests.renderAdminAuditLogsRouteRendersErrorPanelWhenLogsAPIFails);
  test('admin ai route renders status workflow shell', adminTests.renderAdminAiRouteRendersStatusWorkflowShell);
  test('device list route renders table shell and primary actions', walletDeviceTests.renderDeviceListRouteRendersTableShellAndPrimaryActions);
  test('create wallet route renders topology step and actions', walletDeviceTests.renderCreateWalletRouteRendersTopologyStepAndActions);
  test('create wallet route shows no-compatible-device message for multisig selection', walletDeviceTests.renderCreateWalletRouteShowsNoCompatibleDeviceMessageForMultisigSelection);
  test('create wallet route configuration shows network warning for Testnet3', walletDeviceTests.renderCreateWalletRouteConfigurationShowsNetworkWarningForTestnet3);
  test('send transaction route renders transaction type selection shell', walletDeviceTests.renderSendTransactionRouteRendersTransactionTypeSelectionShell);
  test('send transaction route redirects viewers back to wallet detail', walletDeviceTests.renderSendTransactionRouteRedirectsViewersBackToWalletDetail);
  test('send transaction route renders failure state when wallet fetch returns 500', walletDeviceTests.renderSendTransactionRouteRendersFailureStateWhenWalletFetchReturns500);
  test('send transaction route renders failure state when wallet fetch times out', walletDeviceTests.renderSendTransactionRouteRendersFailureStateWhenWalletFetchTimesOut);
  test('connect device route renders selector and method shells', walletDeviceTests.renderConnectDeviceRouteRendersSelectorAndMethodShells);
  test('connect device route search handles empty results and clear-filters recovery', walletDeviceTests.renderConnectDeviceRouteSearchHandlesEmptyResultsAndClearFiltersRecovery);
  test('connect device route hides usb and qr options when context is not secure', walletDeviceTests.renderConnectDeviceRouteHidesUsbAndQrOptionsWhenContextIsNotSecure);
  test('connect device route renders save failure feedback when API returns 500', walletDeviceTests.renderConnectDeviceRouteRendersSaveFailureFeedbackWhenAPIReturns500);
  test('import wallet route renders format selection options', importAuthTests.renderImportWalletRouteRendersFormatSelectionOptions);
  test('import wallet route renders validation failure feedback when API returns 500', importAuthTests.renderImportWalletRouteRendersValidationFailureFeedbackWhenAPIReturns500);
  test('import wallet descriptor step rejects oversized upload file', importAuthTests.renderImportWalletDescriptorStepRejectsOversizedUploadFile);
  test('import wallet descriptor step rejects invalid upload extension', importAuthTests.renderImportWalletDescriptorStepRejectsInvalidUploadExtension);
  test('import wallet route renders hardware import step shell', importAuthTests.renderImportWalletRouteRendersHardwareImportStepShell);
  test('import wallet route renders qr scan step shell', importAuthTests.renderImportWalletRouteRendersQrScanStepShell);
  test('import wallet hardware step shows HTTPS requirement in insecure context', importAuthTests.renderImportWalletHardwareStepShowsHTTPSRequirementInInsecureContext);
  test('import wallet qr step shows HTTPS camera warning in insecure context', importAuthTests.renderImportWalletQrStepShowsHTTPSCameraWarningInInsecureContext);
  test('account route renders profile, password, and 2fa sections', importAuthTests.renderAccountRouteRendersProfilePasswordAnd2faSections);
  test('admin settings route renders websocket error panel when stats API fails', adminTests.renderAdminSettingsRouteRendersWebsocketErrorPanelWhenStatsAPIFails);
  test('unknown authenticated route redirects to dashboard', importAuthTests.renderUnknownAuthenticatedRouteRedirectsToDashboard);
  test('expired authenticated session redirects to login when /auth/me returns 401', importAuthTests.renderExpiredAuthenticatedSessionRedirectsToLoginWhenAuthMeReturns401);
  test('unauthenticated root route renders login screen', importAuthTests.renderUnauthenticatedRootRouteRendersLoginScreen);

  // The rest of the suite runs at Desktop Chrome's 1280x720. The dashboard's
  // retired two-column row only ever appeared above 1800px, so this is the one
  // width where its return would be visible. Nested so it inherits
  // setupRenderRegressionErrorChecks() from the outer describe.
  test.describe('wide viewport', () => {
    test.use({ viewport: { width: 1920, height: 1080 } });

    test('dashboard stacks wallets and activity full width at 1920px', coreTests.renderDashboardWideViewportStacksSections);
  });

  test.describe('narrow viewport', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('wallet detail wraps compact transaction stat tiles at 390px', coreTests.renderWalletDetailNarrowViewportWrapsStatsTiles);
  });
});

// Registered in the render lane, including the two narrow widths that exposed
// page-wide scrolling. Each check sweeps all target widths on one reused
// Playwright page/context to avoid 3x cold browser-context boots while keeping
// every geometry and contrast assertion identical.
for (const darkMode of [false, true]) {
  test.describe(`visual consistency ${darkMode ? 'dark' : 'light'}`, () => {
    setupRenderRegressionErrorChecks();
    test('dashboard choices expose state and readable labels', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderDashboardChoiceContrastAndSemantics(page, darkMode));
    });
    test('admin system setting choices expose readable labels', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderAdminSettingsChoiceContrastAndSemantics(page, darkMode));
    });
    test('settings choices expose state and readable labels', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderSettingsChoiceContrastAndSemantics(page, darkMode));
    });
    test('device account choices expose readable labels', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderDeviceAccountChoiceContrastAndSemantics(page, darkMode));
    });
    test('wallet progress exposes readable labels', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderWalletProgressContrastAndSemantics(page, darkMode));
    });
    test('VC28-10 wallet chart selectors meet contrast and preserve semantics', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryWalletChartSelectorContrast(page, darkMode));
    });
    test('VC28-10 settings selectors meet contrast and preserve semantics', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondarySettingsSelectorContrast(page, darkMode));
    });
    test('VC28-10 wallet access selectors meet contrast and preserve semantics', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryWalletAccessSelectorContrast(page, darkMode));
    });
    test('VC28-10 address type selectors meet contrast and preserve semantics', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryAddressTypeSelectorContrast(page, darkMode));
    });
    test('VC28-10 device back action meets contrast and preserves outcome', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryDeviceBackActionContrast(page, darkMode));
    });
    test('VC28-10 device add path action meets contrast and preserves outcome', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryDeviceAddPathActionContrast(page, darkMode));
    });
    test('VC28-10 create wallet cancel meets contrast and preserves outcome', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryCreateWalletCancelContrast(page, darkMode));
    });
    test('VC28-10 import wallet cancel meets contrast and preserves outcome', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryImportWalletCancelContrast(page, darkMode));
    });
    test('VC28-10 connect device back meets contrast and preserves outcome', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, WIDE_AND_MOBILE_WIDTHS, () => secondaryText.renderSecondaryConnectDeviceBackContrast(page, darkMode));
    });
    test('shared actions show readable keyboard focus', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => choiceFocus.renderSharedActionKeyboardFocus(page, darkMode));
    });
    test('selected settings tabs remain readable', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => visualConsistency.renderSettingsSelectedContrast(page, darkMode));
    });
    test('wallet settings overflow stays local', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => visualConsistency.renderWalletSettingsOverflow(page, darkMode));
    });
    test('device identity and accounts fit the content', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => visualConsistency.renderDeviceResponsiveLayout(page, darkMode));
    });
    test('long device labels and multiple accounts stay bounded', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => visualConsistency.renderDeviceResponsiveLayout(page, darkMode, true));
    });
    test('relationship navigation supports keyboard and direct entry', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => visualConsistency.renderRelationshipKeyboardJourney(page, darkMode));
    });
    test('wallet connection preserves the keyboard-selected signer draft', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => walletConnection.renderWalletConnectionKeepsSignerDraft(page, darkMode));
    });
    test('wallet signer refresh failure offers recovery', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => walletConnection.renderWalletRefreshRetry(page, darkMode));
    });
    for (const outcome of ['created', 'auto-merged', 'explicit-merge', 'conflict-return'] as const) {
      test(`embedded device connection returns after ${outcome}`, async ({ page }) => {
        test.setTimeout(60000);
        await sweepWidths(page, ALL_WIDTHS, () => walletConnection.renderWalletEmbeddedSave(page, darkMode, outcome));
      });
    }
  });
}

for (const darkMode of [false, true]) {
  test.describe(`list entry ${darkMode ? 'dark' : 'light'}`, () => {
    setupRenderRegressionErrorChecks();
    test('wallet actions fit grid', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => listEntry.renderWalletListGridActionsFit(page, darkMode));
    });
    test('wallet actions fit table', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => listEntry.renderWalletListTableActionsFit(page, darkMode));
    });
    test('wallet actions fit grid after table', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => listEntry.renderWalletListReturnToGridActionsFit(page, darkMode));
    });
    test('wallet cards support keyboard and pointer entry', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => listEntry.renderWalletCardEntry(page, darkMode));
    });
    test('grouped device cards separate entry from editing', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => listEntry.renderGroupedDeviceEntry(page, darkMode));
    });
  });
}

for (const darkMode of [false, true]) {
  test.describe(`control visibility ${darkMode ? 'dark' : 'light'}`, () => {
    setupRenderRegressionErrorChecks();
    for (const action of ['Generate', 'Cancel'] as const) {
      test(`${action} remains readable on hover`, async ({ page }) => {
        test.setTimeout(60000);
        await sweepWidths(page, ALL_WIDTHS, () => controlVisibility.renderGhostActionContrast(page, darkMode, action));
      });
    }
    for (const [receiveCount, changeCount] of [[1, 1], [123, 0]]) {
      test(`address labels and counts remain readable (${receiveCount}/${changeCount})`, async ({ page }) => {
        test.setTimeout(60000);
        await sweepWidths(page, ALL_WIDTHS, () => controlVisibility.renderAddressLabelContrast(page, darkMode, receiveCount, changeCount));
      });
    }
    test('Generate fits before hidden ancestors scroll', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, ALL_WIDTHS, () => controlVisibility.renderAddressGenerateFits(page, darkMode));
    });
    for (const state of ['owned', 'shared', 'empty'] as const) {
      // owned and shared also cover the 640px breakpoint between sm control and md shell.
      const widths = state === 'empty' ? ALL_WIDTHS : [1440, 640, 390, 320];
      test(`device toolbar fits with ${state} devices`, async ({ page }) => {
        test.setTimeout(60000);
        await sweepWidths(page, widths, () => controlVisibility.renderDeviceToolbarFits(page, darkMode, state));
      });
    }
  });
}

// Shared focus owners affect every registered palette; batch palettes into
// two halves per theme on a reused page to avoid 28 separate context boots.
const PALETTE_MIDPOINT = Math.ceil(choiceFocus.SHARED_ACTION_FOCUS_PALETTES.length / 2);
const PALETTE_BATCHES = [
  { label: 'batch 1', palettes: choiceFocus.SHARED_ACTION_FOCUS_PALETTES.slice(0, PALETTE_MIDPOINT) },
  { label: 'batch 2', palettes: choiceFocus.SHARED_ACTION_FOCUS_PALETTES.slice(PALETTE_MIDPOINT) },
] as const;

for (const darkMode of [false, true]) {
  test.describe(`shared palette focus ${darkMode ? 'dark' : 'light'}`, () => {
    test.use({ viewport: { width: 1440, height: 1000 } });
    setupRenderRegressionErrorChecks();
    for (const batch of PALETTE_BATCHES) {
      test(`palettes (${batch.label}) retain readable action focus`, async ({ page }) => {
        test.setTimeout(90000);
        for (let index = 0; index < batch.palettes.length; index += 1) {
          if (index > 0) {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
          }
          await choiceFocus.renderPaletteSharedActionFocus(page, darkMode, batch.palettes[index]);
        }
      });
    }
  });
}

for (const darkMode of [false, true]) {
  test.describe(`mobile drawer ${darkMode ? 'dark' : 'light'}`, () => {
    setupRenderRegressionErrorChecks();
    test('keyboard focus stays inside navigation', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, DRAWER_WIDTHS, width => mobileDrawer.renderMobileDrawerKeyboardLifecycle(page, darkMode, width));
    });
    test('close paths restore the menu trigger', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, DRAWER_WIDTHS, width => mobileDrawer.renderMobileDrawerClosePaths(page, darkMode, width));
    });
    test('navigation focuses the destination', async ({ page }) => {
      test.setTimeout(60000);
      await sweepWidths(page, DRAWER_WIDTHS, width => mobileDrawer.renderMobileDrawerNavigationFocus(page, darkMode, width));
    });
    test.describe('390px dialogs and resize', () => {
      test.use({ viewport: { width: 390, height: 1000 } });
      test('About and shortcuts receive and return focus', ({ page }) => mobileDrawer.renderMobileDrawerSiblingDialogs(page, darkMode));
      test('notifications remain usable inside navigation', ({ page }) => mobileDrawer.renderMobileDrawerNotificationsRemainInline(page, darkMode));
      test('desktop resize retires the mobile modal', ({ page }) => mobileDrawer.renderMobileDrawerResizeCleanup(page, darkMode));
    });
  });
}
