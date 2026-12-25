import { appIconImage, DEFAULT_APP_ICON } from "./appIcons";

/** The app's own mark over the screens that stand in for the window. The heading beside it names the app. */
export const AppMark = () => <img className="app-mark" src={appIconImage(DEFAULT_APP_ICON)} alt="" width={56} height={56} draggable={false} />;
