import React, { useState, useEffect } from 'react'
import { 
  BatteryCharging, 
  History, 
  Receipt, 
  BarChart3,
  ChevronLeft, 
  ChevronRight 
} from 'lucide-react'
import { type NavigationTab } from './types'

/**
 * Properties for the Sidebar component.
 */
interface SidebarProps {
  /** The identifier of the currently active tab. */
  activeTab: NavigationTab
  /** Callback fired when the user selects a different tab. */
  onTabChange: (tab: NavigationTab) => void
}

const NAV_ITEMS = [
  { 
    id: 'sessions', 
    label: 'Sessions', 
    icon: History, 
    ariaLabel: 'Navigate to Sessions' 
  },
  { 
    id: 'tariffs', 
    label: 'Tariffs', 
    icon: Receipt, 
    ariaLabel: 'Navigate to Tariffs' 
  },
  {
    id: 'analytics',
    label: 'Analytics',
    icon: BarChart3,
    ariaLabel: 'Navigate to Analytics'
  },
] as const

/**
 * Desktop-first sidebar navigation menu.
 * 
 * This component is fixed to the left of the viewport and is only visible 
 * on medium screens and larger (`md:flex`). It supports a collapsible "rail" 
 * mode to save screen space, persisting the user's preference in localStorage.
 *
 * @param props - Component properties ({@link SidebarProps})
 * @returns The rendered sidebar element.
 */
export const Sidebar: React.FC<SidebarProps> = ({ activeTab, onTabChange }) => {
  const [isCollapsed, setIsCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem('sidebar-collapsed')
      return saved ? JSON.parse(saved) : false
    } catch {
      return false
    }
  })

  useEffect(() => {
    localStorage.setItem('sidebar-collapsed', JSON.stringify(isCollapsed))
  }, [isCollapsed])

  return (
    <aside 
      className={`hidden md:flex shrink-0 flex-col bg-surface/80 backdrop-blur-md border-r border-secondary/10 transition-all duration-300 ease-in-out h-[100dvh] sticky top-0 ${
        isCollapsed ? 'w-[72px]' : 'w-[240px]'
      }`}
    >
      {/* Brand Header */}
      <div className="flex min-h-[64px] shrink-0 items-center border-b border-secondary/10 px-[16px] py-[8px]">
        <BatteryCharging className="size-[32px] shrink-0 text-accent" />
        <span className={`min-w-0 font-bold text-lg leading-tight text-primary [overflow-wrap:anywhere] ${
          isCollapsed ? 'w-0 overflow-hidden whitespace-nowrap opacity-0' : 'ml-[12px]'
        }`}>
          EV Analytics
        </span>
      </div>

      {/* Navigation Links */}
      <nav className="flex-1 space-y-[4px] px-[8px] py-[16px]">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon
          const isActive = activeTab === item.id
          
          return (
            <button
              key={item.id}
              onClick={() => onTabChange(item.id)}
              aria-label={item.ariaLabel}
              aria-current={isActive ? 'page' : undefined}
              className={`group relative flex min-h-[44px] w-full items-center justify-center rounded-xl py-[12px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${
                isActive 
                  ? 'bg-accent/10 text-accent-text hover:bg-accent/15'
                  : 'text-secondary hover:bg-secondary/5 hover:text-primary focus-visible:bg-secondary/5 focus-visible:text-primary'
              }`}
            >
              {isCollapsed ? (
                <Icon className="size-[24px] shrink-0" />
              ) : (
                <div className="flex w-full min-w-0 items-center gap-[12px] px-[4px] text-left">
                  <Icon className="size-[24px] shrink-0" />
                  <span className="min-w-0 font-bold leading-tight [overflow-wrap:anywhere]">
                    {item.label}
                  </span>
                </div>
              )}
              
              {isCollapsed && (
                <div className="absolute left-[64px] bg-primary text-surface px-3 py-1.5 rounded-lg text-sm font-bold opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-events-none transition-opacity duration-300 whitespace-nowrap z-50 shadow-lg border border-secondary/10">
                  {item.label}
                </div>
              )}
            </button>
          )
        })}
      </nav>

      {/* Toggle Button */}
      <div className="shrink-0 border-t border-secondary/10 p-[8px]">
        <button
          onClick={() => setIsCollapsed(!isCollapsed)}
          aria-label="Toggle Sidebar"
          className="flex min-h-[44px] w-full items-center justify-center rounded-xl py-[12px] text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent hover:text-primary hover:bg-secondary/5 focus-visible:bg-secondary/5 focus-visible:text-primary"
        >
          {isCollapsed ? (
            <ChevronRight className="size-[24px]" />
          ) : (
            <div className="flex w-full min-w-0 items-center gap-[12px] px-[4px] text-left">
              <ChevronLeft className="size-[24px] shrink-0" />
              <span className="min-w-0 font-bold leading-tight [overflow-wrap:anywhere]">Collapse</span>
            </div>
          )}
        </button>
      </div>
    </aside>
  )
}
