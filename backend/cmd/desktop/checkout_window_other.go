//go:build (!darwin && !windows) || (darwin && !cgo)

package main

func handleCheckoutWindowHelperCommand(args []string) (bool, error) {
	if len(args) > 0 && args[0] == checkoutWindowHelperFlag {
		return true, errInAppCheckoutUnsupported
	}
	return false, nil
}

func desktopCheckoutWindowHooks() (func(targetURL, title, returnOrigin string, onFailure func(string)) error, func()) {
	return nil, nil
}

func closeDesktopCheckoutWindow() {}
