import { Stack, usePathname } from 'expo-router';
import { useWindowDimensions, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { BigShouldersDisplay_500Medium } from '@expo-google-fonts/big-shoulders-display';
import { FragmentMono_400Regular } from '@expo-google-fonts/fragment-mono';
import { Geist_400Regular, Geist_500Medium } from '@expo-google-fonts/geist';
import { ConsentSheet } from '../consent';
import { Sidebar, isWide } from '../Sidebar';
import { useSynapse } from '../store';
import { FONT, useTheme } from '../theme';

// a deep link straight into a chat still gets a back button to the list
export const unstable_settings = { anchor: 'index' };

export default function Layout() {
  const t = useTheme();
  const [loaded] = useFonts({ BigShouldersDisplay_500Medium, FragmentMono_400Regular, Geist_400Regular, Geist_500Medium });
  // iPhone Duo open (or an iPad): the desktop's sidebar on the left, the chat beside it. Folded, a phone again.
  const wide = isWide(useWindowDimensions());
  const { mode } = useSynapse();
  const pathname = usePathname();
  const side = wide && (mode === 'account' || mode === 'demo') && pathname !== '/login';
  if (!loaded) return null;
  return (
    <View style={{ flex: 1, flexDirection: 'row', backgroundColor: t.paper }}>
      <StatusBar style="auto" />
      {side && <Sidebar />}
      <View style={{ flex: 1 }}>
      <Stack screenOptions={{
        headerStyle: { backgroundColor: t.paper },
        headerTintColor: t.ink,
        headerTitleStyle: { fontFamily: FONT.sansMedium, fontSize: 16 },
        headerShadowVisible: false,
        headerBackButtonDisplayMode: 'minimal',
        contentStyle: { backgroundColor: t.paper },
      }}>
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="room/[key]" options={{ title: '' }} />
        <Stack.Screen name="agent/[id]" options={{ title: '' }} />
        <Stack.Screen name="new" options={{ presentation: 'modal', title: 'New agent' }} />
        <Stack.Screen name="settings" options={{ title: 'Settings' }} />
        <Stack.Screen name="live" options={{ title: 'Live' }} />
        <Stack.Screen name="login" options={{ headerShown: false, animation: 'fade' }} />
      </Stack>
      </View>
      <ConsentSheet />
    </View>
  );
}
