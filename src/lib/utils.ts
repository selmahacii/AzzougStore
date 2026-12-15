import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
export { getBackendUrl } from "./backend-url"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

